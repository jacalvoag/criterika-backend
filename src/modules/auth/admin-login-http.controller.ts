import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Body,
  Controller,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AdminLoginApplication } from './admin-login-application.js';
import { adminRefreshCookie } from './admin-session-cookie.js';
import {
  sendAuthResult,
  type AuthResponseResult,
} from './auth-http-response.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RateLimitedOperation,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';

@Controller('api/v1/admin/auth')
export class AdminLoginHttpController {
  constructor(
    @Inject(AdminLoginApplication)
    private readonly application: AdminLoginApplication,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  @Post('challenges')
  async create(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'admin_challenge', (id) =>
      this.application.createChallenge(body, key, id),
    );
  }

  @Post('challenges/:challengeId/resend')
  async resend(
    @Req() request: Request,
    @Res() response: Response,
    @Param('challengeId') challengeId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.handle(request, response, 'admin_resend', (id) =>
      this.application.resend(challengeId, key, id),
    );
  }

  @Post('challenges/:challengeId/verify')
  async verify(
    @Req() request: Request,
    @Res() response: Response,
    @Param('challengeId') challengeId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'admin_verify', (id) =>
      this.application.verify(challengeId, body, key, id),
    );
  }

  private async handle(
    request: Request,
    response: Response,
    operation: RateLimitedOperation,
    work: (requestId: string) => Promise<AuthResponseResult>,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    try {
      const ip = request.ip;
      if (!ip || isIP(ip) === 0)
        throw new Error('Dirección de conexión no disponible.');
      const limit = await this.limiter.check(ip, operation);
      if (!limit.allowed)
        return sendAuthResult(response, requestId, {
          status: 429,
          body: {
            code: 'RATE_LIMITED',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
        });
      const result = await work(requestId);
      if (result.status === 200 && operation === 'admin_verify') {
        // The refresh secret never goes in JSON: it becomes the HttpOnly cookie.
        const { refreshToken, ...session } = result.body as {
          refreshToken: string;
          sessionExpiresAt: string;
        };
        response.setHeader(
          'Set-Cookie',
          adminRefreshCookie(
            refreshToken,
            new Date(session.sessionExpiresAt),
            new Date(),
          ),
        );
        return sendAuthResult(response, requestId, {
          ...result,
          body: session,
        });
      }
      return sendAuthResult(response, requestId, result);
    } catch {
      return sendAuthResult(response, requestId, {
        status: 500,
        body: { code: 'INTERNAL_ERROR' },
      });
    }
  }
}
