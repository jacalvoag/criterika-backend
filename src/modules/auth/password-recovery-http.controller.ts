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
} from './auth-http-response.js';
import { PasswordRecoveryApplication } from './password-recovery-application.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';

@Controller('api/v1/auth')
export class PasswordRecoveryHttpController {
  constructor(
    @Inject(PasswordRecoveryApplication)
    private readonly application: PasswordRecoveryApplication,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  @Post('password-reset-requests')
  async request(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'recovery_request', (id) =>
      this.application.request(body, key, id),
    );
  }

  @Post('password-resets')
  async reset(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'recovery', (id) =>
      this.application.reset(body, key, id),
    );
  }

  private async handle(
    request: Request,
    response: Response,
    operation: 'recovery_request' | 'recovery',
    work: (requestId: string) => Promise<AuthResponseResult>,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    try {
      const ip = request.ip;
      if (!ip || isIP(ip) === 0)
        throw new Error('Dirección de conexión no disponible.');
      const limit = await this.limiter.check(ip, operation);
      if (!limit.allowed)
        return sendAuthResult(response, requestId, {
          status: 429,
          body: {
            code: 'RATE_LIMITED',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
        });
      const result = await work(requestId);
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
