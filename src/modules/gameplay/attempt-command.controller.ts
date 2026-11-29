import {
  Body,
  Controller,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import {
  parseRegistrationId,
  parseRegistrationIdempotencyKey,
} from '../auth/registration-request.js';
import {
  problem,
  requestIdOf,
  sendProblem,
  PlayerEconomyProblemFilter,
  type CorrelatedRequest,
  type ProblemCode,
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
import { AttemptCommandService } from './attempt-command.service.js';

export function rejectAttempt(
  request: CorrelatedRequest,
  response: Response,
  code: ProblemCode,
) {
  if (code === 'AUTHENTICATION_REQUIRED')
    response.setHeader('WWW-Authenticate', 'Bearer');
  return sendProblem(request, response, problem(code));
}

export function sendAttempt(
  request: CorrelatedRequest,
  response: Response,
  status: number,
  view: unknown,
) {
  response.setHeader('X-Request-Id', requestIdOf(request));
  response.setHeader('Cache-Control', 'no-store');
  return response
    .status(status)
    .type('application/json')
    .end(JSON.stringify(view));
}

function zoneFrom(body: unknown) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'zonaHoraria'
  )
    return null;
  const { zonaHoraria } = body as { zonaHoraria: unknown };
  if (
    typeof zonaHoraria !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9_+\-/]{0,99}$/.test(zonaHoraria)
  )
    return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zonaHoraria });
    return zonaHoraria;
  } catch {
    return null;
  }
}

@Controller('api/v1')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class AttemptCommandController {
  constructor(
    @Inject(AttemptCommandService)
    private readonly service: AttemptCommandService,
  ) {}

  @Post('levels/:id/attempts')
  @PlayerEconomyRateLimitedRoute('attempt_start')
  async start(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('id') rawId: string,
    @Headers('idempotency-key') rawKey: unknown,
    @Body() body: unknown,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    const id = parseRegistrationId(rawId);
    const key = parseRegistrationIdempotencyKey(rawKey || undefined);
    if (!id.ok || requestHasUndeclaredInput(request, [], true))
      return rejectAttempt(request, response, 'INVALID_REQUEST');
    if (!key.ok) return rejectAttempt(request, response, key.reason);
    const zonaHoraria = zoneFrom(body);
    if (!zonaHoraria)
      return rejectAttempt(request, response, 'VALIDATION_FAILED');
    const result = await this.service.start(player, {
      id: id.value,
      key: key.value,
      requestId: requestIdOf(request),
      zonaHoraria,
    });
    if (result.kind === 'rejected')
      return rejectAttempt(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return sendAttempt(request, response, 201, result.view);
  }

  @Post('attempts/:id/abandonments')
  @PlayerEconomyRateLimitedRoute('attempt_abandon')
  async abandon(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('id') rawId: string,
    @Headers('idempotency-key') rawKey: unknown,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    const id = parseRegistrationId(rawId);
    const key = parseRegistrationIdempotencyKey(rawKey || undefined);
    if (!id.ok || requestHasUndeclaredInput(request, []))
      return rejectAttempt(request, response, 'INVALID_REQUEST');
    if (!key.ok) return rejectAttempt(request, response, key.reason);
    const result = await this.service.abandon(player, {
      id: id.value,
      key: key.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return rejectAttempt(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return sendAttempt(request, response, 200, result.view);
  }
}
