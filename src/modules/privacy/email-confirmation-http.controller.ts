import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Body,
  Controller,
  Headers,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  sendAuthResult,
  type AuthResponseResult,
} from '../auth/auth-http-response.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RegistrationRateLimiter,
} from '../auth/registration-http.controller.js';
import { EmailConfirmationApplication } from './email-confirmation-application.js';

@Controller('api/v1/privacy')
export class EmailConfirmationHttpController {
  constructor(
    @Inject(EmailConfirmationApplication)
    private readonly application: EmailConfirmationApplication,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  @Post('email-confirmations')
  async confirm(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    try {
      const ip = request.ip;
      if (!ip || isIP(ip) === 0)
        throw new Error('Dirección de conexión no disponible.');
      const limit = await this.limiter.check(ip, 'email_confirmation');
      if (!limit.allowed)
        return sendAuthResult(response, requestId, {
          status: 429,
          body: {
            code: 'RATE_LIMITED',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
        });
      const result: AuthResponseResult = await this.application.confirm(
        body,
        key,
        requestId,
      );
      if (result.status === 204) {
        response.setHeader('Idempotency-Replayed', String(result.replayed));
        return response.status(204).send();
      }
      return sendAuthResult(response, requestId, result);
    } catch {
      return sendAuthResult(response, requestId, {
        status: 500,
        body: { code: 'INTERNAL_ERROR' },
      });
    }
  }
}
