import {
  Controller,
  Get,
  Inject,
  Param,
  Req,
  Res,
  UseGuards,
  UseFilters,
} from '@nestjs/common';
import type { Response } from 'express';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import { parseRegistrationId } from '../auth/registration-request.js';
import {
  PlayerEconomyProblemFilter,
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
import { rejectAttempt, sendAttempt } from './attempt-command.controller.js';
import { AttemptHistoryService } from './attempt-history.service.js';
import type { AttemptStatus } from './attempt-heartbeat.types.js';

function isAttemptStatus(value: unknown): value is AttemptStatus {
  return ['EN_CURSO', 'APROBADO', 'FALLIDO', 'ABANDONADO', 'CANCELADO'].some(
    (status) => status === value,
  );
}

@Controller('api/v1')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class AttemptHistoryController {
  constructor(
    @Inject(AttemptHistoryService)
    private readonly service: AttemptHistoryService,
  ) {}

  @Get('attempts/:id')
  @PlayerEconomyRateLimitedRoute('attempt_detail')
  async detail(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('id') rawId: string,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    const id = parseRegistrationId(rawId);
    if (!id.ok || requestHasUndeclaredInput(request, []))
      return rejectAttempt(request, response, 'INVALID_REQUEST');
    const result = await this.service.detail(player, id.value);
    if (result.kind === 'rejected')
      return rejectAttempt(request, response, result.code);
    return sendAttempt(request, response, 200, result.view);
  }

  @Get('me/attempts')
  @PlayerEconomyRateLimitedRoute('attempt_history')
  async list(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (
      requestHasUndeclaredInput(request, [
        'estado',
        'nivelId',
        'limit',
        'cursor',
      ])
    )
      return rejectAttempt(request, response, 'INVALID_REQUEST');
    const { estado, nivelId, limit = '20', cursor } = request.query;
    const level =
      nivelId === undefined ? undefined : parseRegistrationId(nivelId);
    if (
      (estado !== undefined && !isAttemptStatus(estado)) ||
      level?.ok === false ||
      typeof limit !== 'string' ||
      !/^(?:[1-9][0-9]?|100)$/.test(limit)
    )
      return rejectAttempt(request, response, 'VALIDATION_FAILED');
    const result = await this.service.list(player, {
      estado: isAttemptStatus(estado) ? estado : undefined,
      nivelId: level?.value,
      limit: Number(limit),
      cursor: typeof cursor === 'string' ? cursor : undefined,
    });
    if (result.kind === 'rejected')
      return rejectAttempt(request, response, result.code);
    return sendAttempt(request, response, 200, result.view);
  }
}
