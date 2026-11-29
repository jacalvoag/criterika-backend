import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { SESSION_POSITION_INVALID } from '../security/repositories/session-management.repository.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 512;
export const DEFAULT_SESSION_LIMIT = 20;
/** Route template: the target goes in the fingerprint, so the key cannot serve another session. */
export const REVOKE_ROUTE = '/api/v1/me/sessions/{sessionId}';

/** SessionInfo of the contract: no token, hash, address or internal column. */
export interface SessionInfo {
  id: string;
  rol: 'JUGADOR';
  creadaEn: string;
  expiraEn: string;
  esActual: boolean;
}
export interface SessionsPage {
  items: SessionInfo[];
  nextCursor: string | null;
}

export type ListSessionsResult =
  | { kind: 'page'; page: SessionsPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };

export type RevokeSessionResult =
  | { kind: 'revoked'; replayed: boolean }
  | {
      kind: 'rejected';
      code:
        | 'AUTHENTICATION_REQUIRED'
        | 'REAUTHENTICATION_REQUIRED'
        | 'RESOURCE_NOT_FOUND'
        | 'IDEMPOTENCY_KEY_REUSED'
        | 'REQUEST_IN_PROGRESS'
        | 'STATE_CONFLICT';
    };

export interface PlayerSessionManagementDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  management: {
    listOwned(
      tx: PoolClient,
      accountId: string,
      currentSessionId: string,
      at: Date,
      limit?: number,
      after?: { sessionId: string },
    ): Promise<{
      items: {
        id: string;
        rol: 'JUGADOR';
        creadaEn: Date;
        expiraEn: Date;
        esActual: boolean;
      }[];
      nextPosition: { sessionId: string } | null;
    }>;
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
    hasRecentConfirmation(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  sessions: {
    revokeOwned(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      clock?: () => Date,
    ): Promise<boolean>;
  };
  idempotency: {
    claim(
      client: PoolClient,
      identity: {
        cuentaId: string;
        sesionId: string;
        metodo: 'DELETE';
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
      respuesta: null,
    ): Promise<void>;
  };
  clock?: () => Date;
}

/** The query string is opaque input: only a decimal 1 to 100 is a limit. */
export function parseSessionLimit(
  value: unknown,
): { ok: true; value: number } | { ok: false } {
  if (value === undefined) return { ok: true, value: DEFAULT_SESSION_LIMIT };
  if (typeof value !== 'string' || !/^[0-9]{1,3}$/.test(value))
    return { ok: false };
  const limit = Number(value);
  return limit >= 1 && limit <= 100
    ? { ok: true, value: limit }
    : { ok: false };
}

export function encodeSessionCursor(sessionId: string): string {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, s: sessionId }),
  ).toString('base64url');
}

export function decodeSessionCursor(
  cursor: unknown,
): { ok: true; sessionId: string | undefined } | { ok: false } {
  if (cursor === undefined) return { ok: true, sessionId: undefined };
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
      Object.keys(value).sort().join(',') === 's,v' &&
      (value as { v: unknown }).v === CURSOR_VERSION &&
      typeof (value as { s: unknown }).s === 'string' &&
      UUID.test((value as { s: string }).s)
    )
      return { ok: true, sessionId: (value as { s: string }).s.toLowerCase() };
  } catch {
    // Falls through to the invalid cursor result.
  }
  return { ok: false };
}

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

class Rejection extends Error {
  constructor(
    readonly code: Extract<RevokeSessionResult, { kind: 'rejected' }>['code'],
  ) {
    super(code);
  }
}

/**
 * Lists and revokes the sessions of the authenticated player. The identity
 * that arrives from the guard is only a starting point: revocation checks the
 * requesting session, its owner's state and the five-minute confirmation again
 * under the account lock, reading the clock after the wait.
 */
export class PlayerSessionManagement {
  constructor(private readonly d: PlayerSessionManagementDependencies) {}

  async list(
    player: VerifiedPlayer,
    input: { cursor: unknown; limit: unknown },
  ): Promise<ListSessionsResult> {
    const limit = parseSessionLimit(input.limit);
    if (!limit.ok) return { kind: 'rejected', code: 'VALIDATION_FAILED' };
    const cursor = decodeSessionCursor(input.cursor);
    if (!cursor.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
    const clock = this.d.clock ?? (() => new Date());
    try {
      const result = await this.d.runner.read((tx) =>
        this.d.management.listOwned(
          tx,
          player.accountId,
          player.sessionId,
          clock(),
          limit.value,
          cursor.sessionId ? { sessionId: cursor.sessionId } : undefined,
        ),
      );
      return {
        kind: 'page',
        page: {
          items: result.items.map((row) => ({
            id: row.id,
            rol: row.rol,
            creadaEn: row.creadaEn.toISOString(),
            expiraEn: row.expiraEn.toISOString(),
            esActual: row.esActual,
          })),
          nextCursor: result.nextPosition
            ? encodeSessionCursor(result.nextPosition.sessionId)
            : null,
        },
      };
    } catch (error) {
      if (!(error instanceof PersistenceInvariantError)) throw error;
      // A position that is not a session of this account (another account's, forged or gone).
      return {
        kind: 'rejected',
        code:
          error.message === SESSION_POSITION_INVALID
            ? 'INVALID_CURSOR'
            : 'AUTHENTICATION_REQUIRED',
      };
    }
  }

  /**
   * DELETE /me/sessions/{id}. Revoking another session keeps its 204 for replay
   * under the same key. Revoking the current one stores nothing: that session can
   * no longer authenticate, so a retry ends in 401 at the guard, never a revived
   * session (same convention as /auth/logout).
   */
  async revoke(
    player: VerifiedPlayer,
    targetId: string,
    key: string,
    requestId: string,
  ): Promise<RevokeSessionResult> {
    const clock = this.d.clock ?? (() => new Date());
    const target = targetId.toLowerCase();
    const current = player.sessionId.toLowerCase();
    const isCurrent = target === current;
    try {
      return await this.d.runner.run(
        { requestId, tipo: 'JUGADOR', actorId: player.accountId },
        async (tx): Promise<RevokeSessionResult> => {
          // Account first, then its sessions in id order, before the key is claimed:
          // the claim row references the requesting session, and claiming first
          // lets two requests hold that reference while waiting for each other.
          await this.d.management.lockOwned(
            tx,
            player.accountId,
            isCurrent ? [current] : [current, target],
          );
          let claim: IdempotencyClaim | null = null;
          if (!isCurrent)
            claim = await this.d.idempotency.claim(
              tx,
              {
                cuentaId: player.accountId,
                sesionId: player.sessionId,
                metodo: 'DELETE',
                ruta: REVOKE_ROUTE,
                clave: key,
              },
              { sessionId: target },
              clock(),
              clock,
            );
          // After every wait (locks and the key store): authentication is checked
          // again before anything is returned, recovered results included. A new
          // claim that fails here is rolled back by the rejection.
          const at = clock();
          if (
            !(await this.d.management.isOwnedActive(
              tx,
              player.accountId,
              current,
              at,
            ))
          )
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (claim?.kind === 'REPLAY')
            return { kind: 'revoked', replayed: true };
          if (claim?.kind === 'MISMATCH')
            return { kind: 'rejected', code: 'IDEMPOTENCY_KEY_REUSED' };
          if (claim?.kind === 'IN_PROGRESS')
            return { kind: 'rejected', code: 'REQUEST_IN_PROGRESS' };
          if (claim?.kind === 'EXPIRED')
            return { kind: 'rejected', code: 'STATE_CONFLICT' };
          const claimId = claim?.kind === 'NEW' ? claim.id : null;
          // A new effect, unlike a recovered one, needs the recent confirmation.
          if (
            !(await this.d.management.hasRecentConfirmation(
              tx,
              player.accountId,
              current,
              at,
            ))
          )
            throw new Rejection('REAUTHENTICATION_REQUIRED');
          if (
            !isCurrent &&
            !(await this.d.management.isOwnedActive(
              tx,
              player.accountId,
              target,
              at,
            ))
          )
            throw new Rejection('RESOURCE_NOT_FOUND');
          if (
            !(await this.d.sessions.revokeOwned(
              tx,
              player.accountId,
              target,
              () => at,
            ))
          )
            throw new Rejection('RESOURCE_NOT_FOUND');
          if (claimId) await this.d.idempotency.confirm(tx, claimId, 204, null);
          return { kind: 'revoked', replayed: false };
        },
      );
    } catch (error) {
      // Throwing rolls back the claim: a refused request leaves no key behind.
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }
}
