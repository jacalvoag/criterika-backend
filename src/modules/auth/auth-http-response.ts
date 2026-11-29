import type { Request, Response } from 'express';

export type AuthResponseResult = {
  status: number;
  body: unknown;
  replayed?: boolean;
};

/** Problem+json mapping shared by the public authentication controllers. */
export function sendAuthResult(
  response: Response,
  requestId: string,
  result: AuthResponseResult,
) {
  if (result.replayed !== undefined) {
    response.setHeader('Idempotency-Replayed', String(result.replayed));
  }
  if (result.status < 400)
    return response.status(result.status).json(result.body);
  const problem = result.body as { code: string; retryAfterSeconds?: number };
  if (
    result.status === 429 &&
    Number.isInteger(problem.retryAfterSeconds) &&
    problem.retryAfterSeconds! >= 1 &&
    problem.retryAfterSeconds! <= 86400
  ) {
    response.setHeader('Retry-After', String(problem.retryAfterSeconds));
  }
  return response.status(result.status).type('application/problem+json').json({
    type: 'about:blank',
    title: 'No se pudo completar la solicitud',
    status: result.status,
    detail: 'No se pudo completar la solicitud.',
    code: problem.code,
    requestId,
  });
}

/** No declared body and no query fields beyond the allowed ones, each exactly once. */
export function requestHasUndeclaredInput(
  request: Request,
  allowed: readonly string[],
): boolean {
  const length = request.headers['content-length'];
  if (
    (length !== undefined && length !== '0') ||
    request.headers['transfer-encoding'] !== undefined
  )
    return true;
  return Object.entries(request.query).some(
    ([name, value]) => !allowed.includes(name) || typeof value !== 'string',
  );
}
