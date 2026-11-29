import { randomUUID } from 'node:crypto';
import { json, urlencoded, type RequestHandler } from 'express';
import { sendAuthResult } from '../auth/auth-http-response.js';

/**
 * Largest accepted body of the two draft routes. A valid document is at most
 * about 640 KB in UTF-8 (100000-point Markdown plus 30 descriptions of 2000
 * points, 4 bytes per point) and at most about 1.9 MB when a client escapes
 * every point as \uXXXX, so 2 MiB covers every valid body and still rejects an
 * excessive one with 413. The limit applies to these routes only.
 */
export const LEGAL_DRAFT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

const DRAFT_ROUTE =
  /^\/api\/v1\/admin\/legal\/documents(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\/?$/i;

/**
 * JSON parser with the draft limit, active only for POST and PUT on the draft
 * routes. It runs before the guards, so an excess is answered here with the
 * project's problem+json (413 PAYLOAD_TOO_LARGE, correlation and no-store),
 * never the parser's own message; no transaction is opened and nothing is
 * audited. Any other parser error (malformed JSON) goes on to the global
 * handling, as for every other route.
 */
export function legalDraftBodyParser(): RequestHandler {
  const parser = json({ limit: LEGAL_DRAFT_BODY_LIMIT_BYTES });
  return (request, response, next) => {
    if (
      !(request.method === 'POST' || request.method === 'PUT') ||
      !DRAFT_ROUTE.test(request.path)
    )
      return next();
    return parser(request, response, (error?: unknown) => {
      if (
        error &&
        (error as { type?: unknown }).type === 'entity.too.large' &&
        !response.headersSent
      ) {
        const requestId = randomUUID();
        response.setHeader('X-Request-Id', requestId);
        response.setHeader('Cache-Control', 'no-store');
        sendAuthResult(response, requestId, {
          status: 413,
          body: { code: 'PAYLOAD_TOO_LARGE' },
        });
        return;
      }
      next(error);
    });
  };
}

interface MiddlewareHost {
  use(handler: RequestHandler): unknown;
}

/**
 * Registers the draft parser first and then the framework defaults (100 KB
 * JSON, urlencoded), because Nest skips its own default parsers once any JSON
 * parser is registered. Call it before the application starts handling
 * requests; every other route keeps the default limit.
 */
export function configureBodyParsing(app: MiddlewareHost): void {
  app.use(legalDraftBodyParser());
  app.use(json());
  app.use(urlencoded({ extended: true }));
}
