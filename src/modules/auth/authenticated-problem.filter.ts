import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { sendAuthResult } from './auth-http-response.js';
import { RateLimitedError } from './registration-rate-limit.guard.js';

/**
 * problem+json for authenticated auth routes: the player guards' 401 and 403 keep its
 * public code and gains correlation; the address limit guard's error is a 429;
 * any other failure is a generic 500.
 */
@Catch()
export class AuthenticatedProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    if (exception instanceof RateLimitedError)
      return sendAuthResult(response, requestId, {
        status: 429,
        body: {
          code: 'RATE_LIMITED',
          retryAfterSeconds: exception.retryAfterSeconds,
        },
      });
    if (
      exception instanceof HttpException &&
      (exception.getStatus() === 401 || exception.getStatus() === 403)
    ) {
      const status = exception.getStatus();
      if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
      const body = exception.getResponse() as { code?: string };
      return sendAuthResult(response, requestId, {
        status,
        body: {
          code:
            body.code ??
            (status === 401
              ? 'AUTHENTICATION_REQUIRED'
              : 'OPERATION_FORBIDDEN'),
        },
      });
    }
    return sendAuthResult(response, requestId, {
      status: 500,
      body: { code: 'INTERNAL_ERROR' },
    });
  }
}
