import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';
import {
  AdminWriteRejection,
  type AdminWriteExecutor,
  type AdminWriteRejectionCode,
  type ProblemDetailError,
} from './admin-write-executor.js';

/** What a repository answers for a write; anything but `saved` and `deleted` rolls everything back. */
export type WriteOutcome<T> =
  /** `status` overrides the one the write was declared with, when the outcome decides it. */
  | { kind: 'saved'; value: T; status?: 200 | 201 | 202 }
  | { kind: 'deleted' }
  | { kind: 'not_found' }
  | { kind: 'version_conflict' }
  | { kind: 'state_conflict' }
  | { kind: 'in_use' }
  | { kind: 'structure_locked' }
  | { kind: 'invalid'; errors?: readonly ProblemDetailError[] }
  /** A domain rejection with its own contract code (reauthentication, balance, life cap). */
  | { kind: 'rejected'; code: AdminWriteRejectionCode };

const REJECTION: Record<
  Exclude<WriteOutcome<unknown>['kind'], 'saved' | 'deleted' | 'rejected'>,
  AdminWriteRejectionCode
> = {
  not_found: 'RESOURCE_NOT_FOUND',
  version_conflict: 'VERSION_CONFLICT',
  state_conflict: 'STATE_CONFLICT',
  in_use: 'STATE_CONFLICT',
  structure_locked: 'STRUCTURE_LOCKED',
  invalid: 'VALIDATION_FAILED',
};

export type AdminSaved<B> =
  | { kind: 'saved'; status: number; body: B | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

export interface AdminWriteSpec<T> {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string;
  key: string;
  requestId: string;
  motivo?: string;
  /** Everything that defines the intention: body and preconditions. */
  fingerprint: unknown;
  /** Status confirmed on success; 204 confirms no body. */
  status: 200 | 201 | 202 | 204;
  run(tx: PoolClient): Promise<WriteOutcome<T>>;
  /** Policy of recent identity for sensitive operations; see AdminWriteOperation. */
  recentIdentity?(tx: PoolClient, clock: () => Date): Promise<boolean>;
  /** The stored, replayable body: what the client was shown. */
  project(value: T): JsonValue;
}

/**
 * Adapter between a repository's outcome and the AdminWriteExecutor: a
 * `saved` outcome is confirmed with its projection, a `deleted` one with a
 * 204 and no body, and every other outcome is thrown as a rejection so the
 * change, its audit rows and the idempotency key roll back together. The
 * body of a replay is the stored projection, never the current state.
 */
export async function runAdminWrite<T, B>(
  executor: AdminWriteExecutor,
  admin: VerifiedAdmin,
  spec: AdminWriteSpec<T>,
): Promise<AdminSaved<B>> {
  const result = await executor.execute(admin, {
    method: spec.method,
    route: spec.route,
    key: spec.key,
    requestId: spec.requestId,
    ...(spec.motivo === undefined ? {} : { motivo: spec.motivo }),
    fingerprint: spec.fingerprint,
    ...(spec.recentIdentity
      ? {
          recentIdentity: (tx: PoolClient, clock: () => Date) =>
            spec.recentIdentity!(tx, clock),
        }
      : {}),
    persist: async (tx) => {
      const outcome = await spec.run(tx);
      if (outcome.kind === 'saved')
        return {
          status: outcome.status ?? spec.status,
          body: spec.project(outcome.value),
        };
      if (outcome.kind === 'deleted') return { status: 204, body: null };
      if (outcome.kind === 'rejected')
        throw new AdminWriteRejection(outcome.code);
      throw new AdminWriteRejection(
        REJECTION[outcome.kind],
        outcome.kind === 'invalid' ? outcome.errors : undefined,
      );
    },
  });
  if (result.kind === 'rejected') return result;
  return {
    kind: 'saved',
    status: result.status,
    body: result.status === 204 ? null : (result.body as unknown as B),
    replayed: result.replayed,
  };
}
