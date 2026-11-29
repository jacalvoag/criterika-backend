import {
  BadRequestException,
  Catch,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { sendAuthResult } from '../auth/auth-http-response.js';

/**
 * Global problem+json for requests rejected before any route runs, such as a
 * malformed JSON body (Nest maps the parser's SyntaxError to a 400 before the
 * guards). The parser message can quote fragments of the body, so it is never
 * forwarded. Other statuses (401, 403, 413, 415, 500, ...) keep their own handling.
 */
@Catch(BadRequestException)
export class InvalidRequestFilter implements ExceptionFilter {
  catch(_exception: BadRequestException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    return sendAuthResult(response, requestId, {
      status: 400,
      body: { code: 'INVALID_REQUEST' },
    });
  }
}
