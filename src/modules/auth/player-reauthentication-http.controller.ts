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
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  CurrentSession,
  SessionAuthGuard,
} from '../security/session-auth.guard.js';
import type { VerifiedSession } from '../security/session-principal.js';
import { AuthenticatedProblemFilter } from './authenticated-problem.filter.js';
import { sendAuthResult } from './auth-http-response.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';
import {
  parseReauthenticationInput,
  SessionReauthentication,
} from './session-reauthentication.js';

@Controller('api/v1/auth')
@UseGuards(SessionAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class PlayerReauthenticationHttpController {
  constructor(
    @Inject(SessionReauthentication)
    private readonly service: SessionReauthentication,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  /** POST /auth/reauthentications: confirms the identity of the current session. */
  @Post('reauthentications')
  async confirm(
    @CurrentSession() session: VerifiedSession,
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
    const input = parseReauthenticationInput(body);
    if (!input.ok)
      return sendAuthResult(response, requestId, {
        status: 422,
        body: { code: 'VALIDATION_FAILED' },
      });
    const ip = request.ip;
    if (!ip || isIP(ip) === 0) throw new Error('Dirección no disponible.');
    const limit = await this.limiter.check(ip, 'reauthentication');
    if (!limit.allowed)
      return sendAuthResult(response, requestId, {
        status: 429,
        body: {
          code: 'RATE_LIMITED',
          retryAfterSeconds: limit.retryAfterSeconds,
        },
      });
    const result = await this.service.confirm(session, input.value, requestId);
    // Each call verifies the password again; there is no response to replay.
    response.setHeader('Idempotency-Replayed', 'false');
    if (result.kind === 'rejected')
      return sendAuthResult(response, requestId, {
        status: result.code === 'RATE_LIMITED' ? 429 : 401,
        body: {
          code: result.code,
          retryAfterSeconds: result.retryAfterSeconds,
        },
      });
    return response.status(200).json({
      confirmadaEn: result.confirmadaEn,
      validaHasta: result.validaHasta,
    });
  }
}
