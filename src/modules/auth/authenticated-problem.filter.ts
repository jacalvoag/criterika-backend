import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { sendAuthResult } from './auth-http-response.js';

/**
 * problem+json for authenticated auth routes: the player guard's 401 keeps its
 * public code and gains correlation; any other failure is a generic 500.
 */
@Catch()
export class AuthenticatedProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    if (exception instanceof HttpException && exception.getStatus() === 401) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      const body = exception.getResponse() as { code?: string };
      return sendAuthResult(response, requestId, {
        status: 401,
        body: { code: body.code ?? 'AUTHENTICATION_REQUIRED' },
      });
    }
    return sendAuthResult(response, requestId, {
      status: 500,
      body: { code: 'INTERNAL_ERROR' },
    });
  }
}
