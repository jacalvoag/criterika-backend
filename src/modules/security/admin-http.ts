import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { parseProfileIfMatch } from '../accounts/player-profile-request.js';
import {
  requestHasUndeclaredInput,
  sendAuthResult,
} from '../auth/auth-http-response.js';
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
import type {
  AdminWriteRejectionCode,
  ProblemDetailError,
} from './admin-write-executor.js';

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_PROGRESS_RETRY_SECONDS = 1;

/** Problem codes of the administrative API and their status. */
export const ADMIN_PROBLEM_STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  AUTHENTICATION_REQUIRED: 401,
  REAUTHENTICATION_REQUIRED: 403,
  IDENTITY_NOT_VERIFIED: 403,
  RESOURCE_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  STATE_CONFLICT: 409,
  STRUCTURE_LOCKED: 409,
  INSUFFICIENT_GEMS: 409,
  LIFE_CAP_EXCEEDED: 409,
  MEDIA_IN_USE: 409,
  VERSION_CONFLICT: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  VALIDATION_FAILED: 422,
  IF_MATCH_REQUIRED: 428,
  SERVICE_UNAVAILABLE: 503,
  LEGAL_CONFIGURATION_MISSING: 503,
} as const;
export type AdminProblemCode = keyof typeof ADMIN_PROBLEM_STATUS;

// A rejection of the write executor must always have an HTTP mapping.
const _covered: Record<AdminWriteRejectionCode, true> = {
  INVALID_CURSOR: true,
  AUTHENTICATION_REQUIRED: true,
  RESOURCE_NOT_FOUND: true,
  VERSION_CONFLICT: true,
  STATE_CONFLICT: true,
  STRUCTURE_LOCKED: true,
  VALIDATION_FAILED: true,
  IDEMPOTENCY_KEY_REUSED: true,
  REQUEST_IN_PROGRESS: true,
  REAUTHENTICATION_REQUIRED: true,
  INSUFFICIENT_GEMS: true,
  LIFE_CAP_EXCEEDED: true,
  MEDIA_IN_USE: true,
  IDENTITY_NOT_VERIFIED: true,
  LEGAL_CONFIGURATION_MISSING: true,
};
void _covered;

/** Correlation and no-store on every response of an administrative route. */
export function beginAdminResponse(response: Response): string {
  const requestId = randomUUID();
  response.setHeader('X-Request-Id', requestId);
  response.setHeader('Cache-Control', 'no-store');
  return requestId;
}

export function sendAdminProblem(
  response: Response,
  requestId: string,
  code: AdminProblemCode,
  errors?: readonly ProblemDetailError[],
) {
  const status = ADMIN_PROBLEM_STATUS[code];
  // Every 401 of an authenticated resource carries the Bearer challenge.
  if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
  if (code === 'REQUEST_IN_PROGRESS')
    response.setHeader('Retry-After', String(IN_PROGRESS_RETRY_SECONDS));
  return sendAuthResult(response, requestId, {
    status,
    body: { code, ...(errors ? { errors } : {}) },
  });
}

/** Written with end(), never json(): a strong ETag must not turn a conditional header into a 304. */
export function sendAdminJson(
  response: Response,
  status: number,
  payload: unknown,
) {
  return response
    .status(status)
    .type('application/json')
    .end(JSON.stringify(payload));
}

export interface WritePreconditions {
  key: string;
  /** Lower-cased resource id, when the route has one. */
  id: string | undefined;
  /** Expected version, when the route requires If-Match. */
  version: bigint | undefined;
}

/**
 * Key, id, If-Match and undeclared input, in that order. Answers the problem
 * itself and returns null when one of them fails.
 */
export function adminWritePreconditions(
  request: Request,
  response: Response,
  requestId: string,
  options: {
    key: unknown;
    id?: string;
    ifMatch?: unknown;
    requireIfMatch: boolean;
    hasId: boolean;
    hasBody: boolean;
  },
): WritePreconditions | null {
  const key = parseRegistrationIdempotencyKey(options.key);
  if (!key.ok) {
    sendAdminProblem(response, requestId, key.reason);
    return null;
  }
  if (options.hasId && !UUID.test(options.id ?? '')) {
    sendAdminProblem(response, requestId, 'INVALID_REQUEST');
    return null;
  }
  let version: bigint | undefined;
  if (options.requireIfMatch) {
    const match = parseProfileIfMatch(options.ifMatch);
    if (!match.ok) {
      sendAdminProblem(response, requestId, match.reason);
      return null;
    }
    version = match.value;
  }
  if (requestHasUndeclaredInput(request, [], options.hasBody)) {
    sendAdminProblem(response, requestId, 'INVALID_REQUEST');
    return null;
  }
  return {
    key: key.value,
    id: options.hasId ? options.id!.toLowerCase() : undefined,
    version,
  };
}
