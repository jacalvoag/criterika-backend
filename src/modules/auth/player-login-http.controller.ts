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
import { PlayerRefreshApplication } from './player-refresh-application.js';
import { PlayerLoginApplication } from './player-login-application.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';

@Controller('api/v1')
export class PlayerLoginHttpController {
  constructor(
    @Inject(PlayerLoginApplication)
    private readonly application: PlayerLoginApplication,
    @Inject(PlayerRefreshApplication)
    private readonly refreshApplication: PlayerRefreshApplication,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  @Post('auth/sessions')
  async login(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'login', (requestId) =>
      this.application.login(body, key, requestId),
    );
  }

  @Post('auth/refresh')
  async refresh(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'refresh', (requestId) =>
      this.refreshApplication.refresh(body, key, requestId),
    );
  }

  private async handle(
    request: Request,
    response: Response,
    operation: 'login' | 'refresh',
    work: (requestId: string) => Promise<AuthResponseResult>,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    // Responses carry secret tokens: never cacheable.
    response.setHeader('Cache-Control', 'no-store');
    try {
      const ip = request.ip;
      if (!ip || isIP(ip) === 0)
        throw new Error('Dirección de conexión no disponible.');
      const limit = await this.limiter.check(ip, operation);
      if (!limit.allowed) {
        if (
          !Number.isInteger(limit.retryAfterSeconds) ||
          limit.retryAfterSeconds < 1 ||
          limit.retryAfterSeconds > 86400
        )
          throw new RangeError('Tiempo de espera inválido.');
        return sendAuthResult(response, requestId, {
          status: 429,
          body: {
            code: 'RATE_LIMITED',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
        });
      }
      return sendAuthResult(response, requestId, await work(requestId));
    } catch {
      return sendAuthResult(response, requestId, {
        status: 500,
        body: { code: 'INTERNAL_ERROR' },
      });
    }
  }
}
