import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Param,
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
import { AuthenticatedProblemFilter } from './authenticated-problem.filter.js';
import { sendAuthResult } from './auth-http-response.js';
import {
  isSessionId,
  PlayerSessionManagement,
} from './player-session-management.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RateLimitedOperation,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

const STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  VALIDATION_FAILED: 422,
  AUTHENTICATION_REQUIRED: 401,
  REAUTHENTICATION_REQUIRED: 403,
  RESOURCE_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  STATE_CONFLICT: 409,
} as const;
const LIST_QUERY: readonly string[] = ['cursor', 'limit'];

/** No declared body and no query fields beyond the allowed ones, each exactly once. */
function malformed(request: Request, allowed: readonly string[]): boolean {
  const length = request.headers['content-length'];
  if (
    (length !== undefined && length !== '0') ||
    request.headers['transfer-encoding'] !== undefined
  )
    return true;
  return Object.entries(request.query).some(
    ([name, value]) => !allowed.includes(name) || typeof value !== 'string',
  );
}

@Controller('api/v1/me')
@UseGuards(PlayerAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class PlayerSessionsHttpController {
  constructor(
    @Inject(PlayerSessionManagement)
    private readonly service: PlayerSessionManagement,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  /** GET /me/sessions: the owner always comes from the verified session. */
  @Get('sessions')
  async list(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (malformed(request, LIST_QUERY))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const limited = await this.limited(
      request,
      response,
      requestId,
      'session_list',
    );
    if (limited) return limited;
    const result = await this.service.list(player, {
      cursor: request.query.cursor,
      limit: request.query.limit,
    });
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return response.status(200).json(result.page);
  }

  @Delete('sessions/:sessionId')
  async revoke(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
    @Param('sessionId') sessionId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    const requestId = this.begin(response);
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok)
      return this.problem(response, requestId, parsedKey.reason);
    if (!isSessionId(sessionId) || malformed(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const limited = await this.limited(
      request,
      response,
      requestId,
      'session_revoke',
    );
    if (limited) return limited;
    const result = await this.service.revoke(
      player,
      sessionId,
      parsedKey.value,
      requestId,
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return response.status(204).send();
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
    code: keyof typeof STATUS | 'IDEMPOTENCY_KEY_REQUIRED',
  ) {
    const status = code === 'IDEMPOTENCY_KEY_REQUIRED' ? 400 : STATUS[code];
    // Every 401 of an authenticated resource carries the Bearer challenge.
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    return sendAuthResult(response, requestId, { status, body: { code } });
  }

  private async limited(
    request: Request,
    response: Response,
    requestId: string,
    operation: RateLimitedOperation,
  ) {
    const ip = request.ip;
    if (!ip || isIP(ip) === 0) throw new Error('Dirección no disponible.');
    const limit = await this.limiter.check(ip, operation);
    if (limit.allowed) return null;
    return sendAuthResult(response, requestId, {
      status: 429,
      body: {
        code: 'RATE_LIMITED',
        retryAfterSeconds: limit.retryAfterSeconds,
      },
    });
  }
}
