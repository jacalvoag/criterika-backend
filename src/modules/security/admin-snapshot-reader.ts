import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { administratorStillAuthorized } from './admin-revalidation.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';
import type { SessionIdentity } from './repositories/session-access.repository.js';

export interface AdminSnapshotDependencies {
  runner: {
    runSnapshot<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  sessions: {
    findActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      role: SessionIdentity['rol'],
      at: Date,
    ): Promise<SessionIdentity | null>;
    lockForRead(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
    ): Promise<void>;
  };
  clock?: () => Date;
}

export type SnapshotRead<T> =
  { authorized: true; value: T } | { authorized: false };

/** PostgreSQL serialization_failure: the snapshot lost a race against a committed change. */
const isSerializationFailure = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === '40001';

/**
 * Consistent administrative read: one REPEATABLE READ transaction with the
 * administrator context. The account is locked FOR SHARE (it may wait for a
 * concurrent change) and the requesting session is checked with a fresh
 * instant; then the session row is locked too, because that lock can also
 * wait, and the session is checked once more with a new instant. Only then
 * does `work` run, with the instant read after every wait. A serialization
 * failure (the snapshot predates a committed change to a locked row) is
 * retried once in a new transaction, never recursively. Reads write nothing
 * and produce no audit event.
 */
export class AdminSnapshotReader {
  constructor(private readonly d: AdminSnapshotDependencies) {}

  private now(): Date {
    return (this.d.clock ?? (() => new Date()))();
  }

  private async authorized(tx: PoolClient, admin: VerifiedAdmin) {
    if (
      !(await administratorStillAuthorized(
        tx,
        admin,
        this.d.sessions,
        this.d.clock,
      ))
    )
      return false;
    await this.d.sessions.lockForRead(tx, admin.accountId, admin.sessionId);
    return (
      (await this.d.sessions.findActive(
        tx,
        admin.accountId,
        admin.sessionId,
        'ADMINISTRADOR',
        this.now(),
      )) !== null
    );
  }

  async read<T>(
    admin: VerifiedAdmin,
    requestId: string,
    work: (tx: PoolClient, at: Date) => Promise<T>,
  ): Promise<SnapshotRead<T>> {
    const attempt = () =>
      this.d.runner.runSnapshot(
        { tipo: 'ADMINISTRADOR', actorId: admin.accountId, requestId },
        async (tx): Promise<SnapshotRead<T>> => {
          if (!(await this.authorized(tx, admin))) return { authorized: false };
          return { authorized: true, value: await work(tx, this.now()) };
        },
      );
    try {
      return await attempt();
    } catch (error) {
      if (!isSerializationFailure(error)) throw error;
      return attempt();
    }
  }
}
