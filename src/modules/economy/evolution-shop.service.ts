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
import type { PlayerOperation } from '../accounts/player-account-access.js';
import type { PlayerAccountAccessResult } from '../accounts/player-account-access.service.js';
import {
  projectCardView,
  type CardViewData,
  type OwnedCard,
} from '../collection/collection-query.service.js';
import type {
  AcceptanceAccessOptions,
  PlayerAcceptanceAccessResult,
} from '../legal/player-acceptance-access.service.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { EvolutionPurchaseResult, EvolutionStage } from './purchases.js';

/**
 * Route of the idempotency scope. The card travels in the hashed body, so the
 * same key reused for another card is rejected as IDEMPOTENCY_KEY_REUSED
 * instead of opening a second purchase.
 */
export const EVOLUTION_PURCHASES_ROUTE =
  '/api/v1/collection/cards/{cardId}/evolutions';

/** Schema EvolutionPurchase. */
export interface EvolutionPurchaseView {
  id: string;
  cartaId: string;
  etapa: EvolutionStage;
  gemasGastadas: number;
  creadaEn: string;
  carta: CardViewData;
  economia: JsonObject;
}

export type EvolutionShopRejectionCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'ACCOUNT_RESTRICTED'
  | 'ACCEPTANCE_REQUIRED'
  | 'INSUFFICIENT_GEMS'
  | 'EVOLUTION_ORDER_REQUIRED'
  | 'EVOLUTION_ALREADY_OWNED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'STATE_CONFLICT'
  | 'LEGAL_CONFIGURATION_MISSING'
  | 'RESOURCE_NOT_FOUND';

type Rejected<C extends EvolutionShopRejectionCode> = {
  kind: 'rejected';
  code: C;
};

export type EvolutionPurchaseOutcome =
  | { kind: 'purchased'; receipt: EvolutionPurchaseView; replayed: boolean }
  | Rejected<EvolutionShopRejectionCode>;
export type EvolutionReceiptResult =
  | { kind: 'receipt'; receipt: EvolutionPurchaseView }
  | Rejected<'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND'>;

interface StoredReceipt {
  id: string;
  cartaId: string;
  etapa: EvolutionStage;
  gemasGastadas: number;
  creadaEn: Date;
  economia: JsonValue;
  carta: JsonValue;
}

type RepositoryRejection = Extract<
  EvolutionPurchaseResult,
  { ok: false }
>['reason'];

export interface EvolutionShopDependencies {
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
    authorize(
      tx: PoolClient,
      accountId: string,
      operation: PlayerOperation,
      at: Date,
    ): Promise<PlayerAccountAccessResult>;
  };
  /** PlayerAcceptanceAccessService. */
  acceptances: {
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
  /** PostgresEvolutionPurchaseRepository. */
  purchases: {
    purchaseOwned(
      tx: PoolClient,
      playerId: string,
      id: string,
      cardId: string,
      stage: EvolutionStage,
      clock?: () => Date,
    ): Promise<
      | { kind: 'purchased' | 'existing'; receipt: StoredReceipt }
      | { kind: 'unavailable' | 'receipt_conflict' }
      | { kind: 'rejected'; reason: RepositoryRejection }
    >;
    getOwned(
      tx: PoolClient,
      playerId: string,
      id: string,
    ): Promise<StoredReceipt | null>;
  };
  /** PostgresCollectionReadRepository: tells a hidden card from a locked one. */
  cards: {
    getOwned(tx: PoolClient, playerId: string, id: string): Promise<unknown>;
  };
  clock?: () => Date;
  /** Receipt UUID per new intention; never taken from the request. */
  newId?: () => string;
}

class Rejection extends Error {
  constructor(readonly code: EvolutionShopRejectionCode) {
    super(code);
  }
}

/**
 * CARD_NOT_OBTAINED and EVOLUTION_DISABLED have no contract code; the
 * operation lists 404 and the generic 409 STATE_CONFLICT for them.
 */
const REPOSITORY_REJECTIONS: Record<
  Exclude<RepositoryRejection, 'CARD_NOT_OBTAINED'>,
  EvolutionShopRejectionCode
> = {
  EVOLUTION_ALREADY_OWNED: 'EVOLUTION_ALREADY_OWNED',
  EVOLUTION_ORDER_REQUIRED: 'EVOLUTION_ORDER_REQUIRED',
  EVOLUTION_DISABLED: 'STATE_CONFLICT',
  INSUFFICIENT_GEMS: 'INSUFFICIENT_GEMS',
};

function receiptView(receipt: StoredReceipt): EvolutionPurchaseView {
  return {
    id: receipt.id,
    cartaId: receipt.cartaId,
    etapa: receipt.etapa,
    gemasGastadas: receipt.gemasGastadas,
    creadaEn: receipt.creadaEn.toISOString(),
    // Card and economy captured at confirmation, never recalculated; only
    // the CardView fields leave the snapshot.
    carta: projectCardView(receipt.carta as unknown as OwnedCard),
    economia: receipt.economia as JsonObject,
  };
}

/**
 * Evolution purchase and the owner's receipt. Same authorization model as
 * LifeShopService: the guard identity is only the starting point; session,
 * account and acceptance are checked again with the server clock inside the
 * data transaction, and again after every wait.
 */
export class EvolutionShopService {
  private readonly clock: () => Date;
  private readonly newId: () => string;

  constructor(private readonly d: EvolutionShopDependencies) {
    this.clock = d.clock ?? (() => new Date());
    this.newId = d.newId ?? randomUUID;
  }

  /**
   * POST /collection/cards/{cardId}/evolutions. Locks the session, claims the
   * key, then authorizes account and acceptance (holding the legal lock),
   * authorizes again after that wait, buys through the repository (its own
   * lock order: account state, card and stages, ownership) and authorizes
   * once more before confirming. Any rejection throws, so the charge, the
   * acquisition, the receipt and the claim roll back together. A replay is a
   * historical recovery that only needs the active session.
   */
  async purchase(
    player: VerifiedPlayer,
    input: {
      cardId: string;
      stage: EvolutionStage;
      key: string;
      requestId: string;
    },
  ): Promise<EvolutionPurchaseOutcome> {
    try {
      return await this.d.runner.run(
        {
          requestId: input.requestId,
          tipo: 'JUGADOR',
          actorId: player.accountId,
        },
        async (tx): Promise<EvolutionPurchaseOutcome> => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: player.accountId,
              sesionId: player.sessionId,
              metodo: 'POST',
              ruta: EVOLUTION_PURCHASES_ROUTE,
              clave: input.key,
            },
            { cartaId: input.cardId, etapa: input.stage },
            this.clock(),
            this.clock,
          );
          const at = this.clock();
          if (!(await this.sessionActive(tx, player, at)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (claim.kind === 'REPLAY')
            return {
              kind: 'purchased',
              receipt: claim.respuesta as unknown as EvolutionPurchaseView,
              replayed: true,
            };
          if (claim.kind === 'MISMATCH')
            throw new Rejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new Rejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED') throw new Rejection('STATE_CONFLICT');

          await this.authorizeAccount(tx, player, at);
          const acceptance = await this.d.acceptances.authorize(
            tx,
            player.accountId,
            'PURCHASE',
            { lockCurrentDocuments: true },
          );
          if (!acceptance.ok) throw new Rejection(acceptance.reason);
          await this.authorizeAt(tx, player, this.clock());

          const outcome = await this.d.purchases.purchaseOwned(
            tx,
            player.accountId,
            this.newId(),
            input.cardId,
            input.stage,
            this.clock,
          );
          if (outcome.kind === 'rejected')
            throw new Rejection(
              await this.rejectionCode(
                tx,
                player,
                input.cardId,
                outcome.reason,
              ),
            );
          if (outcome.kind === 'unavailable')
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (outcome.kind !== 'purchased')
            throw new PersistenceInvariantError(
              `Compra de evolución inconsistente: ${outcome.kind}.`,
            );
          // purchaseOwned may have waited for the player locks; the charge,
          // the acquisition and the receipt roll back if this fails.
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

  /** GET /me/evolution-purchases/{id}: another player's receipt is not found. */
  receipt(
    player: VerifiedPlayer,
    purchaseId: string,
  ): Promise<EvolutionReceiptResult> {
    return this.d.runner.read(async (tx): Promise<EvolutionReceiptResult> => {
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

  /** A card the player cannot see is not found; a visible one is a conflict. */
  private async rejectionCode(
    tx: PoolClient,
    player: VerifiedPlayer,
    cardId: string,
    reason: RepositoryRejection,
  ): Promise<EvolutionShopRejectionCode> {
    if (reason !== 'CARD_NOT_OBTAINED') return REPOSITORY_REJECTIONS[reason];
    return (await this.d.cards.getOwned(tx, player.accountId, cardId))
      ? 'STATE_CONFLICT'
      : 'RESOURCE_NOT_FOUND';
  }

  private async authorizeAt(tx: PoolClient, player: VerifiedPlayer, at: Date) {
    if (!(await this.sessionActive(tx, player, at)))
      throw new Rejection('AUTHENTICATION_REQUIRED');
    await this.authorizeAccount(tx, player, at);
  }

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
