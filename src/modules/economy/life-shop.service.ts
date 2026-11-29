import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  IdempotencyClaim,
  IdempotencyIdentity,
} from '../../database/idempotency-store.js';
import {
  PersistenceInvariantError,
  type JsonObject,
  type JsonValue,
} from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type {
  EffectiveAccountStatus,
  PlayerOperation,
} from '../accounts/player-account-access.js';
import type { PlayerAccountAccessResult } from '../accounts/player-account-access.service.js';
import type {
  AcceptanceAccessOptions,
  PlayerAcceptanceAccessResult,
} from '../legal/player-acceptance-access.service.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { projectEconomy, type EconomyView } from './economy-projection.js';
import {
  getLifePackageBlocks,
  LIFE_PACKAGES,
  type LifePackageAccountBlock,
  type LifePackageBlockReason,
  type LifePackageId,
} from './purchases.js';
import type { PlayerStateRow } from './repositories/game-economy.repository.js';

/** Route of the idempotency scope; the buyer is always the verified account. */
export const LIFE_PURCHASES_ROUTE = '/api/v1/me/life-purchases';

/** Schema LifePackage. */
export interface LifePackageView {
  id: LifePackageId;
  vidas: number;
  costoGemas: number;
  disponible: boolean;
  motivosBloqueo: LifePackageBlockReason[];
}
/** Schema LifePackages. */
export interface LifePackagesView {
  paquetes: LifePackageView[];
  economia: EconomyView;
}
/** Schema LifePurchase. */
export interface LifePurchaseView {
  id: string;
  paqueteId: LifePackageId;
  vidasAgregadas: number;
  gemasGastadas: number;
  creadaEn: string;
  economia: JsonObject;
}

export type LifeShopRejectionCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'ACCOUNT_RESTRICTED'
  | 'ACCEPTANCE_REQUIRED'
  | 'INSUFFICIENT_GEMS'
  | 'LIFE_CAP_EXCEEDED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'STATE_CONFLICT'
  | 'LEGAL_CONFIGURATION_MISSING'
  | 'RESOURCE_NOT_FOUND';

type Rejected<C extends LifeShopRejectionCode> = { kind: 'rejected'; code: C };

export type PackagesResult =
  | { kind: 'packages'; view: LifePackagesView }
  | Rejected<'AUTHENTICATION_REQUIRED' | 'LEGAL_CONFIGURATION_MISSING'>;
export type PurchaseResult =
  | { kind: 'purchased'; receipt: LifePurchaseView; replayed: boolean }
  | Rejected<Exclude<LifeShopRejectionCode, 'RESOURCE_NOT_FOUND'>>;
export type ReceiptResult =
  | { kind: 'receipt'; receipt: LifePurchaseView }
  | Rejected<'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND'>;

interface StoredReceipt {
  id: string;
  paqueteId: LifePackageId;
  vidasAgregadas: number;
  gemasGastadas: number;
  creadaEn: Date;
  economia: JsonObject;
}

export interface LifeShopDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  /** Session policy of security (PostgresSessionManagementRepository). */
  management: {
    lockOwned(
      tx: PoolClient,
      accountId: string,
      sessionIds: string[],
    ): Promise<void>;
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  /** PlayerAccountAccessService. */
  accounts: {
    status(
      tx: PoolClient,
      accountId: string,
      at: Date,
    ): Promise<EffectiveAccountStatus | null>;
    authorize(
      tx: PoolClient,
      accountId: string,
      operation: PlayerOperation,
      at: Date,
    ): Promise<PlayerAccountAccessResult>;
  };
  /** PlayerAcceptanceAccessService. */
  acceptances: {
    pending(
      tx: PoolClient,
      accountId: string,
    ): Promise<
      | { ok: true; pending: boolean }
      | { ok: false; reason: 'LEGAL_CONFIGURATION_MISSING' }
    >;
    authorize(
      tx: PoolClient,
      accountId: string,
      operation: PlayerOperation,
      options?: AcceptanceAccessOptions,
    ): Promise<PlayerAcceptanceAccessResult>;
  };
  idempotency: {
    claim(
      client: PoolClient,
      identity: IdempotencyIdentity,
      body: unknown,
      now: Date,
      clock?: () => Date,
    ): Promise<IdempotencyClaim>;
    confirm(
      client: PoolClient,
      id: string,
      codigoHttp: number,
      respuesta: JsonValue,
    ): Promise<void>;
  };
  /** PostgresLifePurchaseRepository. */
  purchases: {
    purchaseOwned(
      tx: PoolClient,
      playerId: string,
      id: string,
      packageId: LifePackageId,
      clock?: () => Date,
    ): Promise<
      | { kind: 'purchased' | 'existing'; receipt: StoredReceipt }
      | { kind: 'unavailable' | 'receipt_conflict' }
      | {
          kind: 'rejected';
          reason: 'LIFE_CAP_EXCEEDED' | 'INSUFFICIENT_GEMS';
        }
    >;
    getOwned(
      tx: PoolClient,
      playerId: string,
      id: string,
    ): Promise<StoredReceipt | null>;
  };
  /** PostgresEconomyReadRepository. */
  economy: {
    getOwned(
      tx: PoolClient,
      playerId: string,
    ): Promise<{ estadoJugador: PlayerStateRow; reservadas: number } | null>;
  };
  clock?: () => Date;
  /** Receipt UUID per new intention; never taken from the request. */
  newId?: () => string;
}

class Rejection extends Error {
  constructor(
    readonly code: Exclude<LifeShopRejectionCode, 'RESOURCE_NOT_FOUND'>,
  ) {
    super(code);
  }
}

const SANCTIONED: readonly EffectiveAccountStatus['estado'][] = [
  'SUSPENDIDA',
  'BLOQUEADA',
];

function receiptView(receipt: StoredReceipt): LifePurchaseView {
  return {
    id: receipt.id,
    paqueteId: receipt.paqueteId,
    vidasAgregadas: receipt.vidasAgregadas,
    gemasGastadas: receipt.gemasGastadas,
    creadaEn: receipt.creadaEn.toISOString(),
    // Economy captured when the purchase was confirmed, never recalculated.
    economia: receipt.economia,
  };
}

/**
 * Life shop (BE-R05): packages, purchase and the owner's receipt. The identity
 * from PlayerAuthGuard is only the starting point; the session, the account
 * and the acceptance are checked again with the server clock inside the same
 * transaction as the data.
 */
export class LifeShopService {
  private readonly clock: () => Date;
  private readonly newId: () => string;

  constructor(private readonly d: LifeShopDependencies) {
    this.clock = d.clock ?? (() => new Date());
    this.newId = d.newId ?? randomUUID;
  }

  /** GET /shop/life-packages: fixed v1 prices with the reasons that block each one. */
  packages(player: VerifiedPlayer): Promise<PackagesResult> {
    return this.d.runner.read(async (tx): Promise<PackagesResult> => {
      const at = this.clock();
      if (!(await this.sessionActive(tx, player, at)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const facts = await this.d.economy.getOwned(tx, player.accountId);
      if (!facts)
        throw new PersistenceInvariantError('Falta el estado del jugador.');
      const state = facts.estadoJugador;
      const reserved = facts.reservadas === 1 ? 1 : 0;
      const projection = projectEconomy({ state, reserved, at });
      if (!projection.ok)
        throw new PersistenceInvariantError('Zona de racha inválida.');
      const account = await this.d.accounts.status(tx, player.accountId, at);
      if (!account)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const acceptance = await this.d.acceptances.pending(tx, player.accountId);
      if (!acceptance.ok)
        return { kind: 'rejected', code: 'LEGAL_CONFIGURATION_MISSING' };
      const restricciones: LifePackageAccountBlock[] = [
        ...(SANCTIONED.includes(account.estado) ? ['SANCION' as const] : []),
        ...(acceptance.pending ? ['ACEPTACION_REQUERIDA' as const] : []),
        ...account.restricciones,
      ];
      const paquetes = (Object.keys(LIFE_PACKAGES) as LifePackageId[]).map(
        (id): LifePackageView => {
          const motivosBloqueo = getLifePackageBlocks(
            {
              paqueteId: id,
              gemas: state.gemasSaldo,
              lives: {
                totales: state.vidasTotales,
                reservadas: reserved,
                proximaRegeneracionEn: state.proximaRegeneracionEn,
              },
              restricciones,
            },
            at,
          );
          return {
            id,
            ...LIFE_PACKAGES[id],
            disponible: motivosBloqueo.length === 0,
            motivosBloqueo,
          };
        },
      );
      return {
        kind: 'packages',
        view: { paquetes, economia: projection.economy },
      };
    });
  }

  /**
   * POST /me/life-purchases. Locks the account and the session, claims the
   * key (the order of the other writers), checks the session again after the
   * waits, then the account and the acceptance, and buys. The session and the
   * account are authorized again with a fresh instant after the legal wait and
   * after purchaseOwned, before confirming. Any rejection throws, so the
   * purchase, the claim and every effect roll back together. A replay is a
   * historical recovery: it only needs the active session (decision 4).
   */
  async purchase(
    player: VerifiedPlayer,
    input: { packageId: LifePackageId; key: string; requestId: string },
  ): Promise<PurchaseResult> {
    try {
      return await this.d.runner.run(
        {
          requestId: input.requestId,
          tipo: 'JUGADOR',
          actorId: player.accountId,
        },
        async (tx): Promise<PurchaseResult> => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: player.accountId,
              sesionId: player.sessionId,
              metodo: 'POST',
              ruta: LIFE_PURCHASES_ROUTE,
              clave: input.key,
            },
            { paqueteId: input.packageId },
            this.clock(),
            this.clock,
          );
          const at = this.clock();
          if (!(await this.sessionActive(tx, player, at)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (claim.kind === 'REPLAY')
            return {
              kind: 'purchased',
              receipt: claim.respuesta as unknown as LifePurchaseView,
              replayed: true,
            };
          if (claim.kind === 'MISMATCH')
            throw new Rejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new Rejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED') throw new Rejection('STATE_CONFLICT');

          await this.authorizeAccount(tx, player, at);
          // Holds the shared legal lock until the end of the transaction.
          const acceptance = await this.d.acceptances.authorize(
            tx,
            player.accountId,
            'PURCHASE',
            { lockCurrentDocuments: true },
          );
          if (!acceptance.ok) throw new Rejection(acceptance.reason);
          // The legal selection may have waited for a publication: the session
          // can expire and a scheduled sanction can start meanwhile.
          await this.authorizeAt(tx, player, this.clock());

          const outcome = await this.d.purchases.purchaseOwned(
            tx,
            player.accountId,
            this.newId(),
            input.packageId,
            this.clock,
          );
          if (outcome.kind === 'rejected') throw new Rejection(outcome.reason);
          if (outcome.kind !== 'purchased')
            throw new PersistenceInvariantError(
              `Compra de vidas inconsistente: ${outcome.kind}.`,
            );
          // purchaseOwned may have waited for the player locks and has already
          // written the charge, the lives, the movement and the receipt. A
          // rejection here throws inside the transaction and rolls them back.
          await this.authorizeAt(tx, player, this.clock());
          const receipt = receiptView(outcome.receipt);
          await this.d.idempotency.confirm(
            tx,
            claim.id,
            201,
            receipt as unknown as JsonValue,
          );
          return { kind: 'purchased', receipt, replayed: false };
        },
      );
    } catch (error) {
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }

  /** GET /me/life-purchases/{id}: another player's receipt is not found. */
  receipt(player: VerifiedPlayer, purchaseId: string): Promise<ReceiptResult> {
    return this.d.runner.read(async (tx): Promise<ReceiptResult> => {
      if (!(await this.sessionActive(tx, player, this.clock())))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const receipt = await this.d.purchases.getOwned(
        tx,
        player.accountId,
        purchaseId,
      );
      return receipt
        ? { kind: 'receipt', receipt: receiptView(receipt) }
        : { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    });
  }

  /** Session and PURCHASE capability at `at`; throws so the transaction rolls back. */
  private async authorizeAt(tx: PoolClient, player: VerifiedPlayer, at: Date) {
    if (!(await this.sessionActive(tx, player, at)))
      throw new Rejection('AUTHENTICATION_REQUIRED');
    await this.authorizeAccount(tx, player, at);
  }

  /** Sanctions are resolved by PlayerAccountAccessService, never here. */
  private async authorizeAccount(
    tx: PoolClient,
    player: VerifiedPlayer,
    at: Date,
  ) {
    const account = await this.d.accounts.authorize(
      tx,
      player.accountId,
      'PURCHASE',
      at,
    );
    if (!account.ok)
      throw new Rejection(
        account.reason === 'ACCOUNT_UNAVAILABLE'
          ? 'AUTHENTICATION_REQUIRED'
          : 'ACCOUNT_RESTRICTED',
      );
  }

  private sessionActive(tx: PoolClient, player: VerifiedPlayer, at: Date) {
    return this.d.management.isOwnedActive(
      tx,
      player.accountId,
      player.sessionId,
      at,
    );
  }
}
