import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { parseSessionLimit } from '../auth/player-session-management.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { parseAcceptanceInput } from './acceptance-input.js';
import type {
  AcceptancePosition,
  LegalAcceptanceSnapshot,
} from './repositories/legal-acceptance.repository.js';

/** Route of the idempotency scope; the owner is always the verified account. */
export const ACCEPTANCES_ROUTE = '/api/v1/me/acceptances';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 512;

/** Acceptance of the contract: no hash, key, token or internal column. */
export interface Acceptance {
  id: string;
  usuarioId: string;
  aceptadaEn: string;
  ip: string | null;
  terminosVersionId: string;
  avisoVersionId: string;
  aceptaTerminos: true;
  reconoceAvisoPresentado: true;
  consienteFinalidadesIds: string[];
}
export interface AcceptancesPage {
  items: Acceptance[];
  nextCursor: string | null;
}

export type ListAcceptancesResult =
  | { kind: 'page'; page: AcceptancesPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };

type RejectionCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'VALIDATION_FAILED'
  | 'LEGAL_VERSION_OUTDATED'
  | 'LEGAL_CONFIGURATION_MISSING'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'STATE_CONFLICT';

export type CreateAcceptanceResult =
  | { kind: 'created'; acceptance: Acceptance; replayed: boolean }
  | { kind: 'rejected'; code: RejectionCode };

export function projectAcceptance(
  snapshot: LegalAcceptanceSnapshot,
): Acceptance {
  return {
    id: snapshot.id,
    usuarioId: snapshot.usuarioId,
    aceptadaEn: snapshot.aceptadaEn.toISOString(),
    ip: snapshot.ip,
    terminosVersionId: snapshot.terminosVersionId,
    avisoVersionId: snapshot.avisoVersionId,
    aceptaTerminos: true,
    reconoceAvisoPresentado: true,
    consienteFinalidadesIds: [...snapshot.consienteFinalidadesIds],
  };
}

/** Opaque, versioned and unsigned: the anchor is always resolved inside the authenticated account. */
export function encodeAcceptanceCursor(acceptanceId: string): string {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, a: acceptanceId }),
  ).toString('base64url');
}

export function decodeAcceptanceCursor(
  cursor: unknown,
): { ok: true; acceptanceId: string | undefined } | { ok: false } {
  if (cursor === undefined) return { ok: true, acceptanceId: undefined };
  if (
    typeof cursor !== 'string' ||
    cursor.length === 0 ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  )
    return { ok: false };
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join(',') === 'a,v' &&
      (value as { v: unknown }).v === CURSOR_VERSION &&
      typeof (value as { a: unknown }).a === 'string' &&
      UUID.test((value as { a: string }).a)
    )
      return {
        ok: true,
        acceptanceId: (value as { a: string }).a.toLowerCase(),
      };
  } catch {
    // Falls through to the invalid cursor result.
  }
  return { ok: false };
}

export interface PlayerAcceptancesDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  acceptances: {
    listOwned(
      tx: PoolClient,
      accountId: string,
      limit: number,
      after?: AcceptancePosition,
    ): Promise<{
      items: LegalAcceptanceSnapshot[];
      nextPosition: AcceptancePosition | null;
    }>;
    createOwned(
      tx: PoolClient,
      accountId: string,
      input: unknown,
      trustedIp: string,
      clock?: () => Date,
    ): Promise<
      | { ok: true; value: LegalAcceptanceSnapshot }
      | { ok: false; reason: string }
    >;
  };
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
  idempotency: {
    claim(
      client: PoolClient,
      identity: {
        cuentaId: string;
        sesionId: string;
        metodo: 'POST';
        ruta: string;
        clave: string;
      },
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
  clock?: () => Date;
}

class Rejection extends Error {
  constructor(readonly code: RejectionCode) {
    super(code);
  }
}

const LEGAL_REJECTIONS: Record<string, RejectionCode> = {
  LEGAL_VERSION_OUTDATED: 'LEGAL_VERSION_OUTDATED',
  LEGAL_CONFIGURATION_MISSING: 'LEGAL_CONFIGURATION_MISSING',
  INVALID_PURPOSES: 'VALIDATION_FAILED',
  INVALID_ACCEPTANCE: 'VALIDATION_FAILED',
  ACCOUNT_UNAVAILABLE: 'AUTHENTICATION_REQUIRED',
};

/**
 * Own acceptance evidence of the authenticated player. The identity from the
 * guard is only a starting point: the requesting session and the account's
 * availability are checked again inside the same snapshot or transaction, and
 * neither sanctions nor privacy restrictions nor a pending acceptance matter,
 * since this is the way to resolve a pending one. The legal selection rules
 * live in the existing repositories.
 */
export class PlayerAcceptancesService {
  constructor(private readonly d: PlayerAcceptancesDependencies) {}

  async list(
    player: VerifiedPlayer,
    input: { cursor: unknown; limit: unknown },
  ): Promise<ListAcceptancesResult> {
    const limit = parseSessionLimit(input.limit);
    if (!limit.ok) return { kind: 'rejected', code: 'VALIDATION_FAILED' };
    const cursor = decodeAcceptanceCursor(input.cursor);
    if (!cursor.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
    const clock = this.d.clock ?? (() => new Date());
    return this.d.runner.read(async (tx): Promise<ListAcceptancesResult> => {
      if (
        !(await this.d.management.isOwnedActive(
          tx,
          player.accountId,
          player.sessionId,
          clock(),
        ))
      )
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      try {
        const page = await this.d.acceptances.listOwned(
          tx,
          player.accountId,
          limit.value,
          cursor.acceptanceId
            ? { acceptanceId: cursor.acceptanceId }
            : undefined,
        );
        return {
          kind: 'page',
          page: {
            items: page.items.map(projectAcceptance),
            nextCursor: page.nextPosition
              ? encodeAcceptanceCursor(page.nextPosition.acceptanceId)
              : null,
          },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'AcceptancePositionError')
          return { kind: 'rejected', code: 'INVALID_CURSOR' };
        throw error;
      }
    });
  }

  /**
   * POST: locks the account and the requesting session, claims the key (the
   * order of the other writers), validates the selection under the legal
   * share lock and checks the session again after every wait. Any rejection
   * throws, so the transaction rolls back and no evidence or claim stays.
   */
  async create(
    player: VerifiedPlayer,
    input: {
      body: unknown;
      key: string;
      ip: string;
      requestId: string;
    },
  ): Promise<CreateAcceptanceResult> {
    const clock = this.d.clock ?? (() => new Date());
    const parsed = parseAcceptanceInput(input.body);
    if (!parsed.ok) return { kind: 'rejected', code: 'VALIDATION_FAILED' };
    const selection = {
      terminosVersionId: parsed.value.terminosVersionId.toLowerCase(),
      avisoVersionId: parsed.value.avisoVersionId.toLowerCase(),
      aceptaTerminos: true,
      reconoceAvisoPresentado: true,
      consienteFinalidadesIds: [...parsed.value.consienteFinalidadesIds].sort(),
    };
    try {
      return await this.d.runner.run(
        {
          requestId: input.requestId,
          tipo: 'JUGADOR',
          actorId: player.accountId,
        },
        async (tx): Promise<CreateAcceptanceResult> => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: player.accountId,
              sesionId: player.sessionId,
              metodo: 'POST',
              ruta: ACCEPTANCES_ROUTE,
              clave: input.key,
            },
            selection,
            clock(),
            clock,
          );
          const active = async () =>
            this.d.management.isOwnedActive(
              tx,
              player.accountId,
              player.sessionId,
              clock(),
            );
          if (!(await active())) throw new Rejection('AUTHENTICATION_REQUIRED');
          // A recovered result is the original evidence: the versions are not
          // compared with the current publication again.
          if (claim.kind === 'REPLAY')
            return {
              kind: 'created',
              acceptance: claim.respuesta as unknown as Acceptance,
              replayed: true,
            };
          if (claim.kind === 'MISMATCH')
            throw new Rejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new Rejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED') throw new Rejection('STATE_CONFLICT');
          const created = await this.d.acceptances.createOwned(
            tx,
            player.accountId,
            selection,
            input.ip,
            clock,
          );
          if (!created.ok)
            throw new Rejection(
              LEGAL_REJECTIONS[created.reason] ?? 'STATE_CONFLICT',
            );
          // The selection can wait for a publication lock: decide again, with a
          // later instant, whether the session still stands. Evidence goes with the rollback.
          if (!(await active())) throw new Rejection('AUTHENTICATION_REQUIRED');
          const acceptance = projectAcceptance(created.value);
          await this.d.idempotency.confirm(tx, claim.id, 201, {
            ...acceptance,
          });
          return { kind: 'created', acceptance, replayed: false };
        },
      );
    } catch (error) {
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }
}
