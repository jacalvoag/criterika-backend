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
import type { Response } from 'express';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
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
import { parseDeletionInput } from './player-privacy-input.js';
import { PlayerPrivacyService } from './player-privacy.service.js';

const IN_PROGRESS_RETRY_SECONDS = 1;

/**
 * POST /me/deletion-requests. Answers 202: the request is accepted, the
 * account is restricted and its sessions are closed, but nothing is erased
 * until the usual review and retention rules allow it.
 */
@Controller('api/v1/me/deletion-requests')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PlayerDeletionHttpController {
  constructor(
    @Inject(PlayerPrivacyService)
    private readonly service: PlayerPrivacyService,
  ) {}

  @Post()
  @PlayerEconomyRateLimitedRoute('privacy_deletion_create')
  async create(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok)
      return sendProblem(request, response, problem(parsedKey.reason));
    if (requestHasUndeclaredInput(request, [], true))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const parsed = parseDeletionInput(body);
    if (!parsed.ok)
      return sendProblem(
        request,
        response,
        problem(
          parsed.code,
          parsed.code === 'VALIDATION_FAILED' ? parsed.errors : undefined,
        ),
      );
    const result = await this.service.requestDeletion(player, {
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected') {
      if (result.code === 'AUTHENTICATION_REQUIRED')
        response.setHeader('WWW-Authenticate', 'Bearer');
      return sendProblem(
        request,
        response,
        problem(result.code),
        result.code === 'REQUEST_IN_PROGRESS'
          ? IN_PROGRESS_RETRY_SECONDS
          : undefined,
      );
    }
    response.setHeader('X-Request-Id', requestIdOf(request));
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return response
      .status(202)
      .type('application/json')
      .end(JSON.stringify(result.receipt));
  }
}
