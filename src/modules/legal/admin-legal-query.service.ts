import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { administratorStillAuthorized } from '../security/admin-revalidation.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { SessionIdentity } from '../security/repositories/session-access.repository.js';
import { AdminLegalCursorProtection } from './admin-legal-cursor.js';
import { parseAdminLegalQuery } from './admin-legal-query.js';
import {
  projectAdminLegalDocument,
  type AdminLegalDocumentView,
} from './admin-legal-view.js';
import {
  AdminLegalPositionError,
  type PostgresAdminLegalReadRepository,
} from './repositories/admin-legal-read.repository.js';
import type { AdminLegalDocumentSnapshot } from './repositories/legal-document.types.js';

export interface AdminLegalDocumentsPage {
  items: AdminLegalDocumentView[];
  nextCursor: string | null;
}
export type ListAdminLegalResult =
  | { kind: 'page'; page: AdminLegalDocumentsPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };
export type GetAdminLegalResult =
  | { kind: 'document'; document: AdminLegalDocumentView }
  | {
      kind: 'rejected';
      code: 'RESOURCE_NOT_FOUND' | 'AUTHENTICATION_REQUIRED';
    };

export interface AdminLegalQueryDependencies {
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
  legal: {
    list(
      tx: PoolClient,
      limit?: number,
      after?: { documentId: string },
    ): ReturnType<PostgresAdminLegalReadRepository['list']>;
    get(tx: PoolClient, id: string): Promise<AdminLegalDocumentSnapshot | null>;
  };
  cursors: AdminLegalCursorProtection;
  clock?: () => Date;
}

/** PostgreSQL serialization_failure: the snapshot lost a race against a committed change. */
const isSerializationFailure = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === '40001';

/**
 * Read-only administrative query of the legal document versions (drafts,
 * history and current ones). Everything happens in one REPEATABLE READ
 * transaction with the administrator context: the account is locked FOR SHARE
 * (it may wait for a concurrent change), then a fresh instant checks the
 * requesting session, and only then are the anchor and the page read from the
 * same snapshot. Nothing is written and reading produces no audit event.
 * A serialization failure (a concurrent change to a locked row) is retried
 * once in a new transaction, which then sees the committed change.
 */
export class AdminLegalQueryService {
  constructor(private readonly d: AdminLegalQueryDependencies) {}

  private async inSnapshot<T>(
    admin: VerifiedAdmin,
    requestId: string,
    work: (tx: PoolClient) => Promise<T>,
  ): Promise<T> {
    const attempt = () =>
      this.d.runner.runSnapshot(
        { tipo: 'ADMINISTRADOR', actorId: admin.accountId, requestId },
        work,
      );
    try {
      return await attempt();
    } catch (error) {
      if (!isSerializationFailure(error)) throw error;
      return attempt();
    }
  }

  /**
   * Account lock and fresh-instant session check (existing utility), then the
   * session row lock (account -> session, the established order) and a final
   * session check with a new instant, since that lock may wait too. A snapshot
   * does not see what committed while the account lock was awaited; locking
   * the session row turns such a change into a serialization failure that is
   * retried, instead of answering from a stale read.
   */
  private async authorized(tx: PoolClient, admin: VerifiedAdmin) {
    const active = await administratorStillAuthorized(
      tx,
      admin,
      this.d.sessions,
      this.d.clock,
    );
    if (!active) return false;
    await this.d.sessions.lockForRead(tx, admin.accountId, admin.sessionId);
    // The session lock can also wait: the definitive check reads the clock
    // again once both locks are held.
    return (
      (await this.d.sessions.findActive(
        tx,
        admin.accountId,
        admin.sessionId,
        'ADMINISTRADOR',
        (this.d.clock ?? (() => new Date()))(),
      )) !== null
    );
  }

  async list(
    admin: VerifiedAdmin,
    query: Record<string, unknown>,
    requestId: string,
  ): Promise<ListAdminLegalResult> {
    const parsed = parseAdminLegalQuery(query);
    if (!parsed.ok) return { kind: 'rejected', code: parsed.reason };
    const { limit, cursor } = parsed.value;
    const binding = { accountId: admin.accountId };
    let after: { documentId: string } | undefined;
    if (cursor !== undefined) {
      const decoded = this.d.cursors.decode(cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = decoded.position;
    }
    return this.inSnapshot(
      admin,
      requestId,
      async (tx): Promise<ListAdminLegalResult> => {
        if (!(await this.authorized(tx, admin)))
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        try {
          const page = await this.d.legal.list(tx, limit, after);
          return {
            kind: 'page',
            page: {
              items: page.items.map(projectAdminLegalDocument),
              nextCursor: page.nextPosition
                ? this.d.cursors.encode(page.nextPosition, binding)
                : null,
            },
          };
        } catch (error) {
          // Only an anchor that no longer exists is the client's problem.
          if (error instanceof AdminLegalPositionError)
            return { kind: 'rejected', code: 'INVALID_CURSOR' };
          throw error;
        }
      },
    );
  }

  async get(
    admin: VerifiedAdmin,
    documentVersionId: string,
    requestId: string,
  ): Promise<GetAdminLegalResult> {
    return this.inSnapshot(
      admin,
      requestId,
      async (tx): Promise<GetAdminLegalResult> => {
        if (!(await this.authorized(tx, admin)))
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        const document = await this.d.legal.get(tx, documentVersionId);
        return document
          ? { kind: 'document', document: projectAdminLegalDocument(document) }
          : { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
      },
    );
  }
}
