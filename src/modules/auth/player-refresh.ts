import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { serverInstant } from '../../database/persistence-checks.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { SessionIdentity } from '../security/repositories/session-access.repository.js';
import type { PlayerSessionView } from './player-session-view.js';

const TOKEN = /^[A-Za-z0-9_-]{32,4096}$/;

/** Contract RefreshInput: closed object, opaque URL-safe token of 32 to 4096 characters. */
export function parsePlayerRefreshInput(
  body: unknown,
): { ok: true; value: { refreshToken: string } } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'refreshToken'
  )
    return { ok: false };
  const { refreshToken } = body as Record<string, unknown>;
  return typeof refreshToken === 'string' && TOKEN.test(refreshToken)
    ? { ok: true, value: { refreshToken } }
    : { ok: false };
}

export interface PlayerRefreshDependencies {
  sessions: {
    findRefreshCandidate(
      tx: PoolClient,
      refreshHash: Uint8Array,
    ): Promise<{
      id: string;
      cuentaId: string;
      coincidencia: 'ACTUAL' | 'ANTERIOR';
    } | null>;
    findActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      role: SessionIdentity['rol'],
      at: Date,
    ): Promise<SessionIdentity | null>;
    rotateRefresh(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      expected: Uint8Array,
      next: Uint8Array,
      clock?: () => Date,
    ): Promise<boolean>;
    revokeOwned(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      clock?: () => Date,
    ): Promise<boolean>;
  };
  access: {
    issueAccess(
      accountId: string,
      sessionId: string,
      at: Date,
      sessionExpiresAt: Date,
    ): { accessToken: string; accessExpiresIn: number };
  };
  view: Pick<PlayerSessionView, 'prepare' | 'compose'>;
}

export type PlayerRefreshResult =
  | {
      kind: 'success';
      value: JsonValue;
      accountId: string;
      sessionId: string;
    }
  | {
      kind: 'rejected';
      code:
        | 'AUTHENTICATION_REQUIRED'
        | 'REFRESH_REUSED'
        | 'LEGAL_CONFIGURATION_MISSING';
    };

const digest = (token: string) =>
  createHash('sha256').update(token, 'ascii').digest();

/**
 * Rotating opaque refresh. The idempotency claim has already resolved the
 * recovery of a lost response (same key, same token, five minutes), so a
 * previous token reaching this point is reuse and revokes the session. The
 * revocation is written before the typed rejection is returned, which lets
 * the caller commit it together with the rejection.
 */
export class PlayerRefreshService {
  constructor(private readonly dependencies: PlayerRefreshDependencies) {}

  async refresh(
    tx: PoolClient,
    refreshToken: string,
    at: Date,
    clock: () => Date = () => at,
  ): Promise<PlayerRefreshResult> {
    const d = this.dependencies;
    const presented = digest(refreshToken);
    const candidate = await d.sessions.findRefreshCandidate(tx, presented);
    if (!candidate) return this.rejected('AUTHENTICATION_REQUIRED');
    // Only active player sessions: revoked, expired, administrator and
    // cancelling accounts are indistinguishable from an unknown token.
    const session = await d.sessions.findActive(
      tx,
      candidate.cuentaId,
      candidate.id,
      'JUGADOR',
      at,
    );
    if (!session) return this.rejected('AUTHENTICATION_REQUIRED');
    if (candidate.coincidencia === 'ANTERIOR')
      return this.revokeForReuse(tx, session, clock);

    const remaining = Math.floor(
      (session.expiraEn.getTime() - at.getTime()) / 1000,
    );
    if (remaining < 1) return this.rejected('AUTHENTICATION_REQUIRED');
    const prepared = await d.view.prepare(tx, session.cuentaId, at);
    if (!prepared.ok)
      return this.rejected(
        prepared.reason === 'ACCOUNT_UNAVAILABLE'
          ? 'AUTHENTICATION_REQUIRED'
          : 'LEGAL_CONFIGURATION_MISSING',
      );

    const nextToken = randomBytes(32).toString('base64url');
    const rotated = await d.sessions.rotateRefresh(
      tx,
      session.cuentaId,
      session.id,
      presented,
      digest(nextToken),
      clock,
    );
    if (!rotated) {
      // The compare-and-swap lost: classify from the state after the lock,
      // never from the answer read before it.
      const again = await d.sessions.findRefreshCandidate(tx, presented);
      return again?.coincidencia === 'ANTERIOR'
        ? this.revokeForReuse(tx, session, clock)
        : this.rejected('AUTHENTICATION_REQUIRED');
    }
    const issuedAt = serverInstant(clock);
    if (session.expiraEn.getTime() - issuedAt.getTime() < 1000)
      return this.rejected('AUTHENTICATION_REQUIRED');
    const access = d.access.issueAccess(
      session.cuentaId,
      session.id,
      issuedAt,
      session.expiraEn,
    );
    return {
      kind: 'success',
      accountId: session.cuentaId,
      sessionId: session.id,
      value: d.view.compose(prepared.view, {
        sessionId: session.id,
        accessToken: access.accessToken,
        refreshToken: nextToken,
        tokenType: 'Bearer',
        accessExpiresIn: access.accessExpiresIn,
        sessionExpiresAt: session.expiraEn,
      }),
    };
  }

  private async revokeForReuse(
    tx: PoolClient,
    session: SessionIdentity,
    clock: () => Date,
  ): Promise<PlayerRefreshResult> {
    await this.dependencies.sessions.revokeOwned(
      tx,
      session.cuentaId,
      session.id,
      clock,
    );
    return this.rejected('REFRESH_REUSED');
  }

  private rejected(
    code: Extract<PlayerRefreshResult, { kind: 'rejected' }>['code'],
  ): PlayerRefreshResult {
    return { kind: 'rejected', code };
  }
}
