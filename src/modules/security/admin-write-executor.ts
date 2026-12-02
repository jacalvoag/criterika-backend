import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { administratorStillAuthorized } from './admin-revalidation.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';
import type { SessionIdentity } from './repositories/session-access.repository.js';

/** Business and protocol rejections an administrative write can end with. */
export type AdminWriteRejectionCode =
  | 'INVALID_CURSOR'
  | 'AUTHENTICATION_REQUIRED'
  | 'RESOURCE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'STATE_CONFLICT'
  | 'STRUCTURE_LOCKED'
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'REAUTHENTICATION_REQUIRED'
  | 'INSUFFICIENT_GEMS'
  | 'LIFE_CAP_EXCEEDED'
  | 'MEDIA_IN_USE'
  | 'IDENTITY_NOT_VERIFIED'
  | 'LEGAL_CONFIGURATION_MISSING';

/**
 * Thrown by `persist` (or by the executor) to reject the operation. It is an
 * exception on purpose: the transaction rolls back, and with it the effect,
 * the audit rows and the idempotency key.
 */
export class AdminWriteRejection extends Error {
  constructor(
    readonly code: AdminWriteRejectionCode,
    readonly errors?: readonly ProblemDetailError[],
  ) {
    super(code);
  }
}

/** One entry of the Problem `errors` array: no SQL, no personal data. */
export interface ProblemDetailError {
  path: string;
  code: string;
  message: string;
}

export interface AdminWriteDependencies {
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
  idempotency: {
    claim(
      client: PoolClient,
      identity: {
        cuentaId: string;
        sesionId: string;
        metodo: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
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

export interface AdminWriteOperation {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Concrete route with its resource ids, never a query string. */
  route: string;
  key: string;
  requestId: string;
  /** Reason recorded in the audit trail; only when the contract asks for one. */
  motivo?: string;
  /** Everything that defines the intention: body and preconditions. */
  fingerprint: unknown;
  /**
   * Runs under the account, session and key locks, after the administrator was
   * authorized again. Returns the status and body to confirm; throws
   * AdminWriteRejection to reject.
   */
  persist(
    tx: PoolClient,
    clock: () => Date,
  ): Promise<{ status: number; body: JsonValue }>;
  /**
   * Only for operations that demand a recent confirmation of identity on top of
   * the ordinary session check. It must read the confirmation first and take
   * the instant afterwards, so a slow query cannot leave an older instant.
   * The executor asks after the key claim (so a replay is covered too) and
   * again after `persist`, before the key is confirmed; false rolls back
   * everything with REAUTHENTICATION_REQUIRED.
   */
  recentIdentity?(tx: PoolClient, clock: () => Date): Promise<boolean>;
}

export type AdminWriteResult =
  | { kind: 'done'; status: number; body: JsonValue; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

/**
 * The shared skeleton of administrative writes. Identity and actor come from
 * the verified session. Lock order: account, session, idempotency key, then
 * whatever `persist` locks. The administrator is authorized again with a new
 * instant after each wait that can matter (the session lock, the key claim)
 * and once more after `persist`, before the key is confirmed; an operation
 * that demands a recent confirmation of identity (`recentIdentity`) is also
 * checked at both points, replays included. Any rejection
 * throws, so the effect, the audit rows and the key roll back together. A
 * replay returns the stored status and body, never the current state; a key
 * that expired is a conflict, never a new effect. READ COMMITTED, like the
 * other writers: the shared session lock keeps a revocation from committing
 * in the middle.
 */
export class AdminWriteExecutor {
  constructor(private readonly d: AdminWriteDependencies) {}

  async execute(
    admin: VerifiedAdmin,
    op: AdminWriteOperation,
  ): Promise<AdminWriteResult> {
    const clock = this.d.clock ?? (() => new Date());
    try {
      return await this.d.runner.run(
        {
          tipo: 'ADMINISTRADOR',
          actorId: admin.accountId,
          requestId: op.requestId,
          ...(op.motivo === undefined ? {} : { motivo: op.motivo }),
        },
        async (tx): Promise<AdminWriteResult> => {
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
          await this.requireRecentIdentity(tx, op, clock);
          if (claim.kind === 'REPLAY')
            return {
              kind: 'done',
              status: claim.codigoHttp,
              body: claim.respuesta,
              replayed: true,
            };
          if (claim.kind === 'MISMATCH')
            throw new AdminWriteRejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new AdminWriteRejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED')
            throw new AdminWriteRejection('STATE_CONFLICT');
          const outcome = await op.persist(tx, clock);
          // `persist` can wait on row locks.
          await this.authorize(tx, admin, clock, false);
          await this.requireRecentIdentity(tx, op, clock);
          await this.d.idempotency.confirm(
            tx,
            claim.id,
            outcome.status,
            outcome.body,
          );
          return {
            kind: 'done',
            status: outcome.status,
            body: outcome.body,
            replayed: false,
          };
        },
      );
    } catch (error) {
      if (error instanceof AdminWriteRejection)
        return {
          kind: 'rejected',
          code: error.code,
          ...(error.errors ? { errors: error.errors } : {}),
        };
      throw error;
    }
  }

  private async requireRecentIdentity(
    tx: PoolClient,
    op: AdminWriteOperation,
    clock: () => Date,
  ): Promise<void> {
    if (op.recentIdentity && !(await op.recentIdentity(tx, clock)))
      throw new AdminWriteRejection('REAUTHENTICATION_REQUIRED');
  }

  private async authorize(
    tx: PoolClient,
    admin: VerifiedAdmin,
    clock: () => Date,
    lockSession: boolean,
  ): Promise<void> {
    if (
      !(await administratorStillAuthorized(tx, admin, this.d.sessions, clock))
    )
      throw new AdminWriteRejection('AUTHENTICATION_REQUIRED');
    if (!lockSession) return;
    await this.d.sessions.lockForRead(tx, admin.accountId, admin.sessionId);
    const active = await this.d.sessions.findActive(
      tx,
      admin.accountId,
      admin.sessionId,
      'ADMINISTRADOR',
      clock(),
    );
    if (!active) throw new AdminWriteRejection('AUTHENTICATION_REQUIRED');
  }
}
