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
import { AuthenticatedProblemFilter } from '../auth/authenticated-problem.filter.js';
import {
  requestHasUndeclaredInput,
  sendAuthResult,
} from '../auth/auth-http-response.js';
import {
  RegistrationRateLimitGuard,
  RegistrationRateLimited,
} from '../auth/registration-rate-limit.guard.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { LEARNING_PATH_QUERY_FIELDS } from './learning-path-query.js';
import { LearningPathQueryService } from './learning-path-query.service.js';

const STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  AUTHENTICATION_REQUIRED: 401,
  VALIDATION_FAILED: 422,
} as const;

/**
 * GET /learning/path: the caller's own path with progress and structural
 * availability. Read-only; no game permission is asked (a sanction or a
 * pending acceptance does not hide the path). The address limit runs before
 * the player guard. The body is written with end(): there is no conditional
 * caching, so Express must not answer 304.
 */
@Controller('api/v1/learning/path')
@UseGuards(RegistrationRateLimitGuard, PlayerAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class LearningPathHttpController {
  constructor(
    @Inject(LearningPathQueryService)
    private readonly service: LearningPathQueryService,
  ) {}

  @Get()
  @RegistrationRateLimited('learning_path')
  async list(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    if (requestHasUndeclaredInput(request, LEARNING_PATH_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.list(
      player,
      request.query as Record<string, unknown>,
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(result.page));
  }

  private problem(
    response: Response,
    requestId: string,
    code: keyof typeof STATUS,
  ) {
    const status = STATUS[code];
    // Every 401 of an authenticated resource carries the Bearer challenge.
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    return sendAuthResult(response, requestId, { status, body: { code } });
  }
}
