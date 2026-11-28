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
import { sendAuthResult } from './auth-http-response.js';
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
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    // Responses carry secret tokens: never cacheable.
    response.setHeader('Cache-Control', 'no-store');
    try {
      const ip = request.ip;
      if (!ip || isIP(ip) === 0)
        throw new Error('Dirección de conexión no disponible.');
      const limit = await this.limiter.check(ip, 'login');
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
      return sendAuthResult(
        response,
        requestId,
        await this.application.login(body, key, requestId),
      );
    } catch {
      return sendAuthResult(response, requestId, {
        status: 500,
        body: { code: 'INTERNAL_ERROR' },
      });
    }
  }
}
