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
import { DICTIONARY_QUERY_FIELDS } from './dictionary-query.js';
import { DictionaryQueryService } from './dictionary-query.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  AUTHENTICATION_REQUIRED: 401,
  RESOURCE_NOT_FOUND: 404,
  VALIDATION_FAILED: 422,
} as const;

/**
 * GET /dictionary/terms and /dictionary/terms/{termId}: the terms the caller
 * already unlocked. Read-only; no game permission is asked (a sanction or a
 * pending acceptance does not hide what the player acquired). The address
 * limit runs before the player guard. Bodies are written with end(): there is
 * no conditional caching, so Express must not answer 304.
 */
@Controller('api/v1/dictionary/terms')
@UseGuards(RegistrationRateLimitGuard, PlayerAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class DictionaryHttpController {
  constructor(
    @Inject(DictionaryQueryService)
    private readonly service: DictionaryQueryService,
  ) {}

  @Get()
  @RegistrationRateLimited('dictionary_list')
  async list(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, DICTIONARY_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.list(
      player,
      request.query as Record<string, unknown>,
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return this.send(response, result.page);
  }

  @Get(':termId')
  @RegistrationRateLimited('dictionary_detail')
  async detail(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
  ) {
    const requestId = this.begin(response);
    if (!UUID.test(termId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.get(player, termId.toLowerCase());
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return this.send(response, result.term);
  }

  private send(response: Response, payload: unknown) {
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(payload));
  }

  private begin(response: Response): string {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    return requestId;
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
