import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Post,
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
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
import {
  RegistrationRateLimitGuard,
  RegistrationRateLimited,
} from '../auth/registration-rate-limit.guard.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { PlayerAcceptancesService } from './player-acceptances.js';

const STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  AUTHENTICATION_REQUIRED: 401,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  STATE_CONFLICT: 409,
  LEGAL_VERSION_OUTDATED: 409,
  VALIDATION_FAILED: 422,
  LEGAL_CONFIGURATION_MISSING: 503,
} as const;
const LIST_QUERY = ['cursor', 'limit'] as const;

/**
 * GET and POST /me/acceptances. The address limit runs before the player
 * guard, and neither route asks for a game permission: a pending acceptance
 * must not block the route that resolves it.
 */
@Controller('api/v1/me/acceptances')
@UseGuards(RegistrationRateLimitGuard, PlayerAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class PlayerAcceptancesHttpController {
  constructor(
    @Inject(PlayerAcceptancesService)
    private readonly service: PlayerAcceptancesService,
  ) {}

  @Get()
  @RegistrationRateLimited('acceptance_list')
  async list(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, LIST_QUERY))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.list(player, {
      cursor: request.query.cursor,
      limit: request.query.limit,
    });
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return response.status(200).json(result.page);
  }

  @Post()
  @RegistrationRateLimited('acceptance_create')
  async create(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = this.begin(response);
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok)
      return this.problem(response, requestId, parsedKey.reason);
    if (
      requestHasUndeclaredInput(request, [], true) ||
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body)
    )
      return this.problem(response, requestId, 'INVALID_REQUEST');
    // Only the connection address (or a proxy configured as trusted) counts;
    // forwarding headers and the body are never a source.
    const ip = request.ip;
    if (!ip || isIP(ip) === 0) throw new Error('Dirección no disponible.');
    const result = await this.service.create(player, {
      body,
      key: parsedKey.value,
      ip,
      requestId,
    });
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return response.status(201).json(result.acceptance);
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
