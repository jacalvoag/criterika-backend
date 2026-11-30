import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { AdminPageCursor } from '../security/admin-page-cursor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { AdminSnapshotReader } from '../security/admin-snapshot-reader.js';
import {
  AdminWriteRejection,
  type AdminWriteExecutor,
  type AdminWriteRejectionCode,
} from '../security/admin-write-executor.js';
import { MAX_MATCHABLE_VERSION } from '../legal/admin-legal-draft-request.js';
import type { AdminTermQuery, TermFields } from './admin-term-request.js';
import { projectAdminTerm, type AdminTermView } from './admin-term-view.js';
import type {
  AdminTermSnapshot,
  PostgresAdminTermReadRepository,
} from './repositories/admin-term-read.repository.js';
import type { PostgresAdminTermWriteRepository } from './repositories/admin-term-write.repository.js';

export const TERMS_ROUTE = '/api/v1/admin/terms';

export type TermReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'INVALID_CURSOR' | 'RESOURCE_NOT_FOUND';
    };

export type TermWriteResult =
  | {
      kind: 'saved';
      status: number;
      term: AdminTermView | null;
      replayed: boolean;
    }
  | { kind: 'rejected'; code: AdminWriteRejectionCode };

export interface AdminTermDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  reads: Pick<PostgresAdminTermReadRepository, 'get' | 'list'>;
  writes: Pick<
    PostgresAdminTermWriteRepository,
    'create' | 'patch' | 'publish' | 'setEnabled' | 'remove'
  >;
  cursors: AdminPageCursor;
}

type Saved =
  | { kind: 'saved'; term: AdminTermSnapshot }
  | { kind: 'not_found' | 'version_conflict' | 'state_conflict' | 'in_use' };

const REJECTION: Record<
  'not_found' | 'version_conflict' | 'state_conflict' | 'in_use',
  AdminWriteRejectionCode
> = {
  not_found: 'RESOURCE_NOT_FOUND',
  version_conflict: 'VERSION_CONFLICT',
  state_conflict: 'STATE_CONFLICT',
  in_use: 'STATE_CONFLICT',
};

/**
 * Administrative dictionary: two snapshot reads and five audited writes. The
 * actor is only the verified session. Reads never audit; a write confirms the
 * change, its audit rows and its idempotency key together (see
 * AdminWriteExecutor). The reason of publish, disable and enable travels in
 * the administrative context, so the audit trail records it.
 */
export class AdminTermService {
  constructor(private readonly d: AdminTermDependencies) {}

  async list(
    admin: VerifiedAdmin,
    requestId: string,
    query: AdminTermQuery,
  ): Promise<
    TermReadResult<{ items: AdminTermView[]; nextCursor: string | null }>
  > {
    const binding = [admin.accountId.toLowerCase(), query.q ?? ''];
    let after: { termId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.cursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { termId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, (tx) =>
        this.d.reads.list(
          tx,
          query.q === undefined ? {} : { q: query.q },
          query.limit,
          after,
        ),
      );
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      return {
        kind: 'ok',
        value: {
          items: read.value.items.map(projectAdminTerm),
          nextCursor: read.value.nextPosition
            ? this.d.cursors.encode(read.value.nextPosition.termId, binding)
            : null,
        },
      };
    } catch (error) {
      // An anchor outside the filters (or deleted) is an invalid cursor.
      if (
        after &&
        error instanceof PersistenceInvariantError &&
        error.message === 'Posición de términos inválida.'
      )
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  async get(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<TermReadResult<AdminTermView>> {
    const read = await this.d.reader.read(admin, requestId, (tx) =>
      this.d.reads.get(tx, id),
    );
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: projectAdminTerm(read.value) };
  }

  create(
    admin: VerifiedAdmin,
    input: { fields: TermFields; key: string; requestId: string },
  ) {
    return this.write(admin, {
      method: 'POST',
      route: TERMS_ROUTE,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { fields: input.fields },
      status: 201,
      run: async (tx) => {
        const term = await this.d.writes.create(tx, input.fields);
        if (!term) throw new PersistenceInvariantError('Término no creado.');
        return { kind: 'saved', term };
      },
    });
  }

  patch(
    admin: VerifiedAdmin,
    input: {
      id: string;
      fields: Partial<TermFields>;
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ) {
    return this.write(admin, {
      method: 'PATCH',
      route: `${TERMS_ROUTE}/${input.id}`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        fields: input.fields,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: (tx) =>
        this.d.writes.patch(
          tx,
          input.id,
          matchable(input.expectedVersion),
          input.fields,
        ),
    });
  }

  publish(admin: VerifiedAdmin, input: Transition) {
    return this.transition(admin, input, 'publish', (tx, v) =>
      this.d.writes.publish(tx, input.id, v),
    );
  }

  disable(admin: VerifiedAdmin, input: Transition) {
    return this.transition(admin, input, 'disable', (tx, v) =>
      this.d.writes.setEnabled(tx, input.id, v, false),
    );
  }

  enable(admin: VerifiedAdmin, input: Transition) {
    return this.transition(admin, input, 'enable', (tx, v) =>
      this.d.writes.setEnabled(tx, input.id, v, true),
    );
  }

  remove(
    admin: VerifiedAdmin,
    input: {
      id: string;
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ) {
    return this.write(admin, {
      method: 'DELETE',
      route: `${TERMS_ROUTE}/${input.id}`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { version: input.expectedVersion.toString() },
      status: 204,
      run: async (tx) => {
        const result = await this.d.writes.remove(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        return result.kind === 'deleted'
          ? ({ kind: 'deleted' } as const)
          : result;
      },
    });
  }

  private transition(
    admin: VerifiedAdmin,
    input: Transition,
    action: 'publish' | 'disable' | 'enable',
    run: (tx: PoolClient, version: bigint) => Promise<Saved>,
  ) {
    return this.write(admin, {
      method: 'POST',
      route: `${TERMS_ROUTE}/${input.id}/${action}`,
      key: input.key,
      requestId: input.requestId,
      motivo: input.motivo,
      fingerprint: {
        motivo: input.motivo,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: (tx) => run(tx, matchable(input.expectedVersion)),
    });
  }

  private async write(
    admin: VerifiedAdmin,
    op: {
      method: 'POST' | 'PATCH' | 'DELETE';
      route: string;
      key: string;
      requestId: string;
      motivo?: string;
      fingerprint: unknown;
      status: 200 | 201 | 204;
      run: (
        tx: PoolClient,
      ) => Promise<Saved | { kind: 'deleted' } | { kind: 'in_use' }>;
    },
  ): Promise<TermWriteResult> {
    const result = await this.d.executor.execute(admin, {
      method: op.method,
      route: op.route,
      key: op.key,
      requestId: op.requestId,
      ...(op.motivo === undefined ? {} : { motivo: op.motivo }),
      fingerprint: op.fingerprint,
      persist: async (tx) => {
        const outcome = await op.run(tx);
        if (outcome.kind === 'saved')
          return {
            status: op.status,
            body: projectAdminTerm(outcome.term) as unknown as JsonValue,
          };
        if (outcome.kind === 'deleted') return { status: 204, body: null };
        throw new AdminWriteRejection(REJECTION[outcome.kind]);
      },
    });
    if (result.kind === 'rejected') return result;
    return {
      kind: 'saved',
      status: result.status,
      term:
        result.status === 204
          ? null
          : (result.body as unknown as AdminTermView),
      replayed: result.replayed,
    };
  }
}

interface Transition {
  id: string;
  motivo: string;
  expectedVersion: bigint;
  key: string;
  requestId: string;
}

/** A version beyond what can be exposed never matches: a conflict, not an SQL overflow. */
function matchable(version: bigint): bigint {
  return version > MAX_MATCHABLE_VERSION ? MAX_MATCHABLE_VERSION + 1n : version;
}
