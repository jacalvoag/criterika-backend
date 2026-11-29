import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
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
  REGISTRATION_RATE_LIMITER,
  type RateLimitedOperation,
  type RegistrationRateLimiter,
} from '../auth/registration-http.controller.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { profileEtag } from './player-profile-view.js';
import { PlayerProfileService } from './player-profile.service.js';

const STATUS = {
  INVALID_REQUEST: 400,
  AUTHENTICATION_REQUIRED: 401,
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
    response.setHeader('ETag', profileEtag(result.profile.version));
    // end(), not json(): Express would turn a matching If-None-Match into a 304,
    // and the contract defines no conditional caching for the profile.
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(result.profile));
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
