import { randomUUID } from 'node:crypto';
import {
  Controller,
  Get,
  Inject,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  requestHasUndeclaredInput,
  sendAuthResult,
} from '../auth/auth-http-response.js';
import { PlayerEconomyProblemFilter } from '../economy/player-economy-problem.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from '../economy/player-economy-rate-limit.guard.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { CurrentAttemptService } from './current-attempt.service.js';

@Controller('api/v1/me/attempts')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class CurrentAttemptController {
  constructor(
    @Inject(CurrentAttemptService)
    private readonly service: CurrentAttemptService,
  ) {}
  @Get('current')
  @PlayerEconomyRateLimitedRoute('attempt_current')
  async get(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    if (requestHasUndeclaredInput(request, []))
      return sendAuthResult(response, requestId, {
        status: 400,
        body: { code: 'INVALID_REQUEST' },
      });
    const result = await this.service.get(player);
    if (result.kind === 'rejected') {
      response.setHeader('WWW-Authenticate', 'Bearer');
      return sendAuthResult(response, requestId, {
        status: 401,
        body: { code: result.code },
      });
    }
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify({ intento: result.intento }));
  }
}
