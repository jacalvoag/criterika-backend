import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { serverInstant } from '../../database/persistence-checks.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { AdminIdentity } from '../accounts/repositories/admin-identity.repository.js';
import type { SessionIdentity } from '../security/repositories/session-access.repository.js';

export interface AdminSessionStoreDependencies {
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
  identities: {
    findEnabled(
      tx: PoolClient,
      accountId: string,
    ): Promise<AdminIdentity | null>;
  };
  access: {
    issueAccess(
      accountId: string,
      sessionId: string,
      at: Date,
      sessionExpiresAt: Date,
    ): { accessToken: string; accessExpiresIn: number };
  };
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  clock?: () => Date;
}

export type AdminRefreshResult =
  | {
      kind: 'success';
      value: JsonValue;
      accountId: string;
      sessionId: string;
    }
  | { kind: 'rejected'; code: 'AUTHENTICATION_REQUIRED' | 'REFRESH_REUSED' };

const digest = (token: string) =>
  createHash('sha256').update(token, 'ascii').digest();

/**
 * Rotating refresh of the administrator session. The expiry is the one fixed
 * at login: refresh never extends the eight hours. A previous token reaching
 * this point is reuse and revokes the session; the revocation is written
 * before the rejection so the caller commits both. Player sessions are never
 * accepted: findActive is asked for the administrator role.
 */
export class AdminSessionRefresh {
  constructor(private readonly d: AdminSessionStoreDependencies) {}

  async refresh(
    tx: PoolClient,
    refreshToken: string,
    at: Date,
    clock: () => Date = () => at,
  ): Promise<AdminRefreshResult> {
    const presented = digest(refreshToken);
    const candidate = await this.d.sessions.findRefreshCandidate(tx, presented);
    if (!candidate) return this.rejected('AUTHENTICATION_REQUIRED');
    const session = await this.d.sessions.findActive(
      tx,
      candidate.cuentaId,
      candidate.id,
      'ADMINISTRADOR',
      at,
    );
    if (!session) return this.rejected('AUTHENTICATION_REQUIRED');
    if (candidate.coincidencia === 'ANTERIOR')
      return this.revokeForReuse(tx, session, clock);
    if (session.expiraEn.getTime() - at.getTime() < 1000)
      return this.rejected('AUTHENTICATION_REQUIRED');
    const identity = await this.d.identities.findEnabled(tx, session.cuentaId);
    if (!identity) return this.rejected('AUTHENTICATION_REQUIRED');

    const nextToken = randomBytes(32).toString('base64url');
    const rotated = await this.d.sessions.rotateRefresh(
      tx,
      session.cuentaId,
      session.id,
      presented,
      digest(nextToken),
      clock,
    );
    if (!rotated) {
      // The compare-and-swap lost: classify from the state after the lock.
      const again = await this.d.sessions.findRefreshCandidate(tx, presented);
      return again?.coincidencia === 'ANTERIOR'
        ? this.revokeForReuse(tx, session, clock)
        : this.rejected('AUTHENTICATION_REQUIRED');
    }
    const issuedAt = serverInstant(clock);
    if (session.expiraEn.getTime() - issuedAt.getTime() < 1000)
      return this.rejected('AUTHENTICATION_REQUIRED');
    const access = this.d.access.issueAccess(
      session.cuentaId,
      session.id,
      issuedAt,
      session.expiraEn,
    );
    return {
      kind: 'success',
      accountId: session.cuentaId,
      sessionId: session.id,
      value: {
        accessToken: access.accessToken,
        tokenType: 'Bearer',
        accessExpiresIn: access.accessExpiresIn,
        sessionExpiresAt: session.expiraEn.toISOString(),
        sessionId: session.id,
        administrador: {
          id: identity.id,
          nombre: identity.nombre,
          rol: 'ADMINISTRADOR',
        },
        refreshToken: nextToken,
      },
    };
  }

  /**
   * Closes the session named by the cookie. It does not need a valid access
   * token, so it works after the 15 minutes. Only an active administrator
   * session is closed; anything else is AUTHENTICATION_REQUIRED.
   */
  async logout(
    refreshToken: string,
    requestId: string,
  ): Promise<'closed' | 'rejected'> {
    const clock = this.d.clock ?? (() => new Date());
    const presented = digest(refreshToken);
    const found = await this.d.runner.read(async (tx) => {
      const candidate = await this.d.sessions.findRefreshCandidate(
        tx,
        presented,
      );
      if (!candidate) return null;
      return this.d.sessions.findActive(
        tx,
        candidate.cuentaId,
        candidate.id,
        'ADMINISTRADOR',
        clock(),
      );
    });
    if (!found) return 'rejected';
    await this.d.runner.run(
      { requestId, tipo: 'ADMINISTRADOR', actorId: found.cuentaId },
      async (tx) => {
        await this.d.sessions.revokeOwned(tx, found.cuentaId, found.id, clock);
      },
    );
    return 'closed';
  }

  private async revokeForReuse(
    tx: PoolClient,
    session: SessionIdentity,
    clock: () => Date,
  ): Promise<AdminRefreshResult> {
    await this.d.sessions.revokeOwned(tx, session.cuentaId, session.id, clock);
    return this.rejected('REFRESH_REUSED');
  }

  private rejected(
    code: Extract<AdminRefreshResult, { kind: 'rejected' }>['code'],
  ): AdminRefreshResult {
    return { kind: 'rejected', code };
  }
}
