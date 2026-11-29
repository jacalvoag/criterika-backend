import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

/** Fail closed when the external deletion evidence cannot be verified. */
export function privacyHttpGate(
  check: () => Promise<void>,
  clock: () => number = Date.now,
): RequestHandler {
  let verifiedUntil = 0;
  return async (_request, response, next) => {
    try {
      if (clock() >= verifiedUntil) {
        await check();
        verifiedUntil = clock() + 5000;
      }
    } catch {
      const requestId = randomUUID();
      response.setHeader('X-Request-Id', requestId);
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Retry-After', '5');
      response.status(503).type('application/problem+json').json({
        type: 'about:blank',
        title: 'Unavailable',
        status: 503,
        detail: 'Servicio no disponible.',
        code: 'SERVICE_UNAVAILABLE',
        requestId,
      });
      return;
    }
    next();
  };
}
