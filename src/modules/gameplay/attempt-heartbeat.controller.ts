import { randomUUID } from 'node:crypto';
import {
  Controller,
  Inject,
  Param,
  Post,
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
import { PlayerEconomyProblemFilter } from '../economy/player-economy.controller.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from '../economy/player-economy-rate-limit.guard.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { AttemptHeartbeatService } from './attempt-heartbeat.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('api/v1/attempts')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class AttemptHeartbeatController {
  constructor(
    @Inject(AttemptHeartbeatService)
    private readonly service: AttemptHeartbeatService,
  ) {}
  @Post(':attemptId/heartbeats')
  @PlayerEconomyRateLimitedRoute('attempt_heartbeat')
  async heartbeat(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('attemptId') id: string,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    if (!UUID.test(id) || requestHasUndeclaredInput(request, []))
      return sendAuthResult(response, requestId, {
        status: 400,
        body: { code: 'INVALID_REQUEST' },
      });
    const result = await this.service.execute(
      player,
      id.toLowerCase(),
      requestId,
    );
    if (result.kind === 'rejected') {
      const status =
        result.code === 'AUTHENTICATION_REQUIRED'
          ? 401
          : result.code === 'RESOURCE_NOT_FOUND'
            ? 404
            : 403;
      if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
      return sendAuthResult(response, requestId, {
        status,
        body: { code: result.code },
      });
    }
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(result.heartbeat));
  }
}
