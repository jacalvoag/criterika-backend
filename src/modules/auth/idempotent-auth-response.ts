import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';

export interface IdempotencyIntention {
  key: string;
  route: string;
}
export interface OperationResponse {
  status: number;
  body: JsonValue;
  sessionBinding?: { accountId: string; sessionId: string };
}
export type UnitOfWorkResult =
  | { kind: 'EXECUTED' | 'REPLAY'; status: number; body: JsonValue }
  | { kind: 'MISMATCH' | 'IN_PROGRESS' | 'EXPIRED' | 'REPLAY_DENIED' };

export interface IdempotentUnitOfWork {
  execute(
    intention: IdempotencyIntention,
    fingerprint: Buffer,
    work: (tx: PoolClient, clock: () => Date) => Promise<OperationResponse>,
    clock?: () => Date,
    requestId?: string,
  ): Promise<UnitOfWorkResult>;
}

/** A unit of work that can tell whether an intention is known without creating it. */
export interface ProbingUnitOfWork extends IdempotentUnitOfWork {
  probe(
    intention: IdempotencyIntention,
    fingerprint: Buffer,
    clock?: () => Date,
    requestId?: string,
  ): Promise<UnitOfWorkResult | { kind: 'UNKNOWN' }>;
}

export const FAILURE_STATUS = {
  INVALID_REQUEST: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  VALIDATION_FAILED: 422,
  INVALID_CREDENTIALS: 401,
  AUTHENTICATION_REQUIRED: 401,
  REFRESH_REUSED: 401,
  CODE_INVALID: 401,
  CODE_EXPIRED: 401,
  LEGAL_CONFIGURATION_MISSING: 503,
  RESOURCE_NOT_FOUND: 404,
  STATE_CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  OPERATION_FORBIDDEN: 403,
  CSRF_REJECTED: 403,
} as const;
export type FailureCode = keyof typeof FAILURE_STATUS;

export const reject = (code: FailureCode): OperationResponse => ({
  status: FAILURE_STATUS[code],
  body: { code },
});

/** An expired key is never a new operation; replay needs an active session. */
export function recoverUnitOfWork(
  result: UnitOfWorkResult,
): OperationResponse & { replayed: boolean } {
  if (result.kind === 'EXECUTED' || result.kind === 'REPLAY')
    return {
      status: result.status,
      body: result.body,
      replayed: result.kind === 'REPLAY',
    };
  const code: Record<
    'MISMATCH' | 'IN_PROGRESS' | 'EXPIRED' | 'REPLAY_DENIED',
    FailureCode
  > = {
    MISMATCH: 'IDEMPOTENCY_KEY_REUSED',
    IN_PROGRESS: 'REQUEST_IN_PROGRESS',
    EXPIRED: 'STATE_CONFLICT',
    REPLAY_DENIED: 'OPERATION_FORBIDDEN',
  };
  return { ...reject(code[result.kind]), replayed: false };
}
