import {
  Body,
  Controller,
  Get,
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
  requestIdOf,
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
import { AttemptAnswerService } from './attempt-answer.service.js';
import { rejectAttempt, sendAttempt } from './attempt-command.controller.js';
import { parseGameAnswer } from './game-answer-input.js';

@Controller('api/v1/attempts')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class AttemptAnswerController {
  constructor(
    @Inject(AttemptAnswerService)
    private readonly service: AttemptAnswerService,
  ) {}

  @Get(':attemptId/execution')
  @PlayerEconomyRateLimitedRoute('attempt_execution')
  async execution(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('attemptId') rawId: string,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    const id = parseRegistrationId(rawId);
    if (!id.ok || requestHasUndeclaredInput(request, []))
      return rejectAttempt(request, response, 'INVALID_REQUEST');
    const result = await this.service.execution(player, id.value);
    if (result.kind === 'rejected')
      return rejectAttempt(request, response, result.code);
    return sendAttempt(request, response, 200, result.view);
  }

  @Post(':attemptId/executions/:executionId/answers')
  @PlayerEconomyRateLimitedRoute('attempt_answer')
  async answer(
    @CurrentPlayer() player: VerifiedPlayer,
    @Param('attemptId') rawId: string,
    @Param('executionId') rawExecution: string,
    @Headers('idempotency-key') rawKey: unknown,
    @Body() body: unknown,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    const attempt = parseRegistrationId(rawId);
    const execution = parseRegistrationId(rawExecution);
    const key = parseRegistrationIdempotencyKey(rawKey || undefined);
    if (
      !attempt.ok ||
      !execution.ok ||
      requestHasUndeclaredInput(request, [], true)
    )
      return rejectAttempt(request, response, 'INVALID_REQUEST');
    if (!key.ok) return rejectAttempt(request, response, key.reason);
    const answer = parseGameAnswer(body);
    if (!answer) return rejectAttempt(request, response, 'VALIDATION_FAILED');
    const result = await this.service.answer(player, {
      attemptId: attempt.value,
      executionId: execution.value,
      key: key.value,
      requestId: requestIdOf(request),
      answer,
    });
    if (result.kind === 'rejected')
      return rejectAttempt(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return sendAttempt(request, response, 200, result.view);
  }
}
