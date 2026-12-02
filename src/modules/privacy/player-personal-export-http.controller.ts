import {
  Controller,
  Get,
  Inject,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import {
  PlayerEconomyProblemFilter,
  problem,
  requestIdOf,
  sendProblem,
  type CorrelatedRequest,
} from '../economy/player-economy-problem.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from '../economy/player-economy-rate-limit.guard.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { PlayerPersonalExportService } from './player-personal-export.service.js';

/**
 * GET /me/privacy/export: the owner's complete data, delivered directly. The
 * address limit runs before the player guard; the recent confirmation of
 * identity is decided by the service inside its snapshot.
 */
@Controller('api/v1/me/privacy/export')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PlayerPersonalExportHttpController {
  constructor(
    @Inject(PlayerPersonalExportService)
    private readonly service: PlayerPersonalExportService,
  ) {}

  @Get()
  @PlayerEconomyRateLimitedRoute('privacy_export')
  async export(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (requestHasUndeclaredInput(request, []))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const result = await this.service.export(player, requestIdOf(request));
    if (result.kind === 'rejected') {
      if (result.code === 'AUTHENTICATION_REQUIRED')
        response.setHeader('WWW-Authenticate', 'Bearer');
      return sendProblem(request, response, problem(result.code));
    }
    response.setHeader('X-Request-Id', requestIdOf(request));
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="criterika-datos-${result.at.toISOString().slice(0, 10)}.json"`,
    );
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(result.data));
  }
}
