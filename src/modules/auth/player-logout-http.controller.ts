import { randomUUID } from 'node:crypto';
import {
  Controller,
  Headers,
  Inject,
  Post,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  CurrentSession,
  SessionAuthGuard,
} from '../security/session-auth.guard.js';
import type { VerifiedSession } from '../security/session-principal.js';
import { AuthenticatedProblemFilter } from './authenticated-problem.filter.js';
import { sendAuthResult } from './auth-http-response.js';
import { PlayerLogoutService } from './player-logout.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

@Controller('api/v1/auth')
@UseGuards(SessionAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class PlayerLogoutHttpController {
  constructor(
    @Inject(PlayerLogoutService)
    private readonly service: PlayerLogoutService,
  ) {}

  /** POST /auth/logout: revokes the current session only. */
  @Post('logout')
  async logout(
    @CurrentSession() session: VerifiedSession,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    const parsed = parseRegistrationIdempotencyKey(key);
    if (!parsed.ok)
      return sendAuthResult(response, requestId, {
        status: 400,
        body: { code: parsed.reason },
      });
    await this.service.logout(session, requestId);
    // The revoked session cannot authenticate a retry, so no response is kept.
    response.setHeader('Idempotency-Replayed', 'false');
    return response.status(204).send();
  }
}
