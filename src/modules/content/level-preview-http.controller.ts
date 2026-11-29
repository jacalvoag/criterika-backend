import { randomUUID } from 'node:crypto';
import {
  Controller,
  Get,
  Inject,
  Param,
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
import { LevelPreviewService } from './level-preview.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('api/v1/levels')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class LevelPreviewHttpController {
  constructor(
    @Inject(LevelPreviewService) private readonly service: LevelPreviewService,
  ) {}

  @Get(':levelId')
  @PlayerEconomyRateLimitedRoute('level_preview')
  async get(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('levelId') id: string,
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
    const result = await this.service.get(player, id.toLowerCase());
    if (result.kind === 'rejected') {
      const status = {
        AUTHENTICATION_REQUIRED: 401,
        RESOURCE_NOT_FOUND: 404,
        LEGAL_CONFIGURATION_MISSING: 503,
      }[result.code];
      if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
      return sendAuthResult(response, requestId, {
        status,
        body: { code: result.code },
      });
    }
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(result.preview));
  }
}
