import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Body,
  Controller,
  Headers,
  Inject,
  Put,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { AuthenticatedProblemFilter } from './authenticated-problem.filter.js';
import { sendAuthResult } from './auth-http-response.js';
import {
  parsePlayerPasswordChangeInput,
  PlayerPasswordChangeService,
} from './player-password-change.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

const STATUS = {
  INVALID_CREDENTIALS: 401,
  AUTHENTICATION_REQUIRED: 401,
  VALIDATION_FAILED: 422,
  STATE_CONFLICT: 409,
  RATE_LIMITED: 429,
} as const;

@Controller('api/v1/me')
@UseGuards(PlayerAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class PlayerPasswordHttpController {
  constructor(
    @Inject(PlayerPasswordChangeService)
    private readonly service: PlayerPasswordChangeService,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  /**
   * PUT /me/password: the operation revokes its own session, so no response is
   * kept for replay. After a lost response the client signs in again or recovers
   * the password by email.
   */
  @Put('password')
  async change(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok)
      return sendAuthResult(response, requestId, {
        status: 400,
        body: { code: parsedKey.reason },
      });
    const input = parsePlayerPasswordChangeInput(body);
    if (!input.ok)
      return sendAuthResult(response, requestId, {
        status: 422,
        body: { code: 'VALIDATION_FAILED' },
      });
    const ip = request.ip;
    if (!ip || isIP(ip) === 0) throw new Error('Dirección no disponible.');
    const limit = await this.limiter.check(ip, 'password_change');
    if (!limit.allowed)
      return sendAuthResult(response, requestId, {
        status: 429,
        body: {
          code: 'RATE_LIMITED',
          retryAfterSeconds: limit.retryAfterSeconds,
        },
      });
    const result = await this.service.change(player, input.value, requestId);
    response.setHeader('Idempotency-Replayed', 'false');
    if (result.kind === 'rejected')
      return sendAuthResult(response, requestId, {
        status: STATUS[result.code],
        body: {
          code: result.code,
          retryAfterSeconds: result.retryAfterSeconds,
        },
      });
    return response.status(204).send();
  }
}
