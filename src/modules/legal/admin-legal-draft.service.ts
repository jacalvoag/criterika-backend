import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { administratorStillAuthorized } from '../security/admin-revalidation.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { SessionIdentity } from '../security/repositories/session-access.repository.js';
import { MAX_MATCHABLE_VERSION } from './admin-legal-draft-request.js';
import {
  projectAdminLegalDocument,
  type AdminLegalDocumentView,
} from './admin-legal-view.js';
import type {
  LegalDraftInput,
  LegalWriteResult,
} from './repositories/legal-document.types.js';

export const DRAFTS_ROUTE = '/api/v1/admin/legal/documents';

export type DraftRejectionCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'RESOURCE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'STATE_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS';

export type DraftWriteResult =
  | {
      kind: 'saved';
      status: 200 | 201;
      document: AdminLegalDocumentView;
      replayed: boolean;
    }
  | { kind: 'rejected'; code: DraftRejectionCode };

export interface AdminLegalDraftDependencies {
  runner: {
    run<T>(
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
  drafts: {
    create(tx: PoolClient, input: LegalDraftInput): Promise<LegalWriteResult>;
    replace(
      tx: PoolClient,
      id: string,
      expectedVersion: bigint,
      input: LegalDraftInput,
    ): Promise<LegalWriteResult>;
  };
  idempotency: {
    claim(
      client: PoolClient,
      identity: {
        cuentaId: string;
        sesionId: string;
        metodo: 'POST' | 'PUT';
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

/** Thrown inside the transaction so that every effect, the key included, rolls back. */
class Rejection extends Error {
  constructor(readonly code: DraftRejectionCode) {
    super(code);
  }
}

/**
 * Creation and full replacement of legal drafts by an administrator. The
 * identity and the actor come from the verified session. Lock order: account,
 * session, idempotency key, then (inside the repository) the destination
 * label and the document row. The administrator is authorized again with a
 * new instant after each wait that can matter (the session lock, the key
 * claim) and once more after the repository work, before the key is
 * confirmed; any rejection throws, so the draft, its purposes, the audit
 * rows and the key are rolled back together. READ COMMITTED, as the other
 * writers: every statement sees what committed before it, and the shared
 * session lock keeps a revocation from committing in the middle.
 */
export class AdminLegalDraftService {
  constructor(private readonly d: AdminLegalDraftDependencies) {}

  create(
    admin: VerifiedAdmin,
    input: { draft: LegalDraftInput; key: string; requestId: string },
  ): Promise<DraftWriteResult> {
    return this.write(admin, {
      method: 'POST',
      route: DRAFTS_ROUTE,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { documento: input.draft, ifMatch: null },
      success: 201,
      persist: (tx) => this.d.drafts.create(tx, input.draft),
    });
  }

  replace(
    admin: VerifiedAdmin,
    input: {
      id: string;
      draft: LegalDraftInput;
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ): Promise<DraftWriteResult> {
    // A version beyond what can be exposed never matches: it is a conflict
    // with the stored document (or a 404), not an SQL overflow.
    const matchable =
      input.expectedVersion > MAX_MATCHABLE_VERSION
        ? MAX_MATCHABLE_VERSION + 1n
        : input.expectedVersion;
    return this.write(admin, {
      method: 'PUT',
      route: `${DRAFTS_ROUTE}/${input.id}`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        documento: input.draft,
        ifMatch: input.expectedVersion.toString(),
      },
      success: 200,
      persist: (tx) =>
        this.d.drafts.replace(tx, input.id, matchable, input.draft),
    });
  }

  private async write(
    admin: VerifiedAdmin,
    op: {
      method: 'POST' | 'PUT';
      route: string;
      key: string;
      requestId: string;
      fingerprint: unknown;
      success: 200 | 201;
      persist: (tx: PoolClient) => Promise<LegalWriteResult>;
    },
  ): Promise<DraftWriteResult> {
    const clock = this.d.clock ?? (() => new Date());
    try {
      return await this.d.runner.run(
        {
          tipo: 'ADMINISTRADOR',
          actorId: admin.accountId,
          requestId: op.requestId,
        },
        async (tx): Promise<DraftWriteResult> => {
          // Account, then session. Both waits end before the instant is read.
          await this.authorize(tx, admin, clock, true);
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: admin.accountId,
              sesionId: admin.sessionId,
              metodo: op.method,
              ruta: op.route,
              clave: op.key,
            },
            op.fingerprint,
            clock(),
            clock,
          );
          // The claim may have waited on another holder of the same key.
          await this.authorize(tx, admin, clock, false);
          if (claim.kind === 'REPLAY')
            return {
              kind: 'saved',
              // Stored status and body: never rebuilt from the current state.
              status: claim.codigoHttp === 201 ? 201 : 200,
              document: claim.respuesta as unknown as AdminLegalDocumentView,
              replayed: true,
            };
          if (claim.kind === 'MISMATCH')
            throw new Rejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new Rejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED') throw new Rejection('STATE_CONFLICT');
          const result = await op.persist(tx);
          switch (result.kind) {
            case 'saved':
              break;
            case 'not_found':
              throw new Rejection('RESOURCE_NOT_FOUND');
            case 'version_conflict':
              throw new Rejection('VERSION_CONFLICT');
            case 'already_published':
            case 'version_label_conflict':
              throw new Rejection('STATE_CONFLICT');
            default:
              // Publication outcomes cannot come from a draft write: internal.
              throw new Error('Resultado inesperado al guardar un borrador.');
          }
          // The repository can wait on the label lock and the row lock.
          await this.authorize(tx, admin, clock, false);
          const document = projectAdminLegalDocument(result.document);
          await this.d.idempotency.confirm(
            tx,
            claim.id,
            op.success,
            document as unknown as JsonValue,
          );
          return {
            kind: 'saved',
            status: op.success,
            document,
            replayed: false,
          };
        },
      );
    } catch (error) {
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }

  /**
   * Account lock and fresh-instant session check; with lockSession, also the
   * shared lock of the session row and a last check with a new instant, since
   * that lock can wait too.
   */
  private async authorize(
    tx: PoolClient,
    admin: VerifiedAdmin,
    clock: () => Date,
    lockSession: boolean,
  ): Promise<void> {
    const active = await administratorStillAuthorized(
      tx,
      admin,
      this.d.sessions,
      clock,
    );
    if (!active) throw new Rejection('AUTHENTICATION_REQUIRED');
    if (!lockSession) return;
    await this.d.sessions.lockForRead(tx, admin.accountId, admin.sessionId);
    const stillActive = await this.d.sessions.findActive(
      tx,
      admin.accountId,
      admin.sessionId,
      'ADMINISTRADOR',
      clock(),
    );
    if (!stillActive) throw new Rejection('AUTHENTICATION_REQUIRED');
  }
}
