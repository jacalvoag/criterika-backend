import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Controller,
  Body,
  Get,
  Headers,
  Inject,
  Patch,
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
  REGISTRATION_RATE_LIMITER,
  type RateLimitedOperation,
  type RegistrationRateLimiter,
} from '../auth/registration-http.controller.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
import {
  parseProfileChanges,
  parseProfileIfMatch,
} from './player-profile-request.js';
import { profileEtag, type UserProfile } from './player-profile-view.js';
import { PlayerProfileService } from './player-profile.service.js';

const STATUS = {
  INVALID_REQUEST: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  AUTHENTICATION_REQUIRED: 401,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  STATE_CONFLICT: 409,
  VERSION_CONFLICT: 412,
  VALIDATION_FAILED: 422,
  IF_MATCH_REQUIRED: 428,
} as const;

@Controller('api/v1/me')
@UseGuards(PlayerAuthGuard)
@UseFilters(AuthenticatedProblemFilter)
export class PlayerProfileHttpController {
  constructor(
    @Inject(PlayerProfileService)
    private readonly service: PlayerProfileService,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  /** GET /me: the owner always comes from the verified session, never from the request. */
  @Get()
  async get(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const limited = await this.limited(
      request,
      response,
      requestId,
      'profile_get',
    );
    if (limited) return limited;
    const result = await this.service.get(player);
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return this.send(response, result.profile);
  }

  /**
   * PATCH /me: nombre and/or apellidos of the verified account. The account,
   * the session and the idempotent result are handled by the service.
   */
  @Patch()
  async update(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = this.begin(response);
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok)
      return this.problem(response, requestId, parsedKey.reason);
    const version = parseProfileIfMatch(ifMatch);
    if (!version.ok) return this.problem(response, requestId, version.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const changes = parseProfileChanges(body);
    if (!changes.ok) return this.problem(response, requestId, changes.reason);
    const limited = await this.limited(
      request,
      response,
      requestId,
      'profile_update',
    );
    if (limited) return limited;
    const result = await this.service.update(player, {
      changes: changes.value,
      expectedVersion: version.value,
      key: parsedKey.value,
      requestId,
    });
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return this.send(response, result.profile);
  }

  /**
   * end(), not json(): Express would turn a matching If-None-Match into a 304,
   * and the contract defines no conditional caching for the profile.
   */
  private send(response: Response, profile: UserProfile) {
    response.setHeader('ETag', profileEtag(profile.version));
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(profile));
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
