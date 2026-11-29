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
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  PlayerEconomyProblemFilter,
  problem,
  requestIdOf,
  sendProblem,
  type CorrelatedRequest,
} from './player-economy-problem.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from './player-economy-rate-limit.guard.js';
import { PlayerEconomyService } from './player-economy.service.js';

const NO_QUERY: readonly string[] = [];
const MOVEMENT_QUERY: readonly string[] = ['cursor', 'limit'];

/** Rejects bodies (no requestBody declared) and unknown or repeated query fields. */
function invalidInput(request: Request, allowed: readonly string[]): boolean {
  const length = request.headers['content-length'];
  if (
    (length !== undefined && length !== '0') ||
    request.headers['transfer-encoding'] !== undefined
  )
    return true;
  return Object.entries(request.query).some(
    ([key, value]) => !allowed.includes(key) || typeof value !== 'string',
  );
}

@Controller('api/v1/me')
// Guards run in order: the address limit is evaluated before authentication.
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PlayerEconomyController {
  constructor(
    @Inject(PlayerEconomyService)
    private readonly service: PlayerEconomyService,
  ) {}

  @Get('economy')
  @PlayerEconomyRateLimitedRoute('economy')
  async economy(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (invalidInput(request, NO_QUERY))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const economy = await this.service.economyOf(player.accountId);
    return this.ok(request, response, economy);
  }

  @Get('progress')
  @PlayerEconomyRateLimitedRoute('progress')
  async progress(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (invalidInput(request, NO_QUERY))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const progress = await this.service.progressOf(player.accountId);
    return this.ok(request, response, progress);
  }

  @Get('gem-movements')
  @PlayerEconomyRateLimitedRoute('gem_movements')
  async gemMovements(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (invalidInput(request, MOVEMENT_QUERY))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const result = await this.service.movementsOf(player.accountId, {
      cursor: request.query.cursor,
      limit: request.query.limit,
    });
    if (!result.ok)
      return sendProblem(
        request,
        response,
        result.reason === 'INVALID_CURSOR'
          ? problem('INVALID_CURSOR')
          : problem('VALIDATION_FAILED', [
              {
                path: 'limit',
                code: 'OUT_OF_RANGE',
                message: 'Debe ser un entero de 1 a 100.',
              },
            ]),
      );
    return this.ok(request, response, result.page);
  }

  private ok(request: CorrelatedRequest, response: Response, body: unknown) {
    // A missing player state behind an active session is an inconsistency.
    if (body === null) throw new Error('Estado de jugador ausente.');
    response.setHeader('X-Request-Id', requestIdOf(request));
    response.setHeader('Cache-Control', 'no-store');
    return response.status(200).json(body);
  }
}
