import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Controller, Headers, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { isAllowedAdminBrowserRequest } from './admin-browser-request.js';
import { AdminRefreshApplication } from './admin-session-refresh-application.js';
import { AdminSessionRefresh } from './admin-session-refresh.js';
import {
  expiredAdminRefreshCookie,
  readAdminRefreshCookie,
  splitAdminSession,
} from './admin-session-cookie.js';
import {
  sendAuthResult,
  type AuthResponseResult,
} from './auth-http-response.js';
import {
  REGISTRATION_RATE_LIMITER,
  type RateLimitedOperation,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

export const ADMIN_PANEL_ORIGINS = Symbol('ADMIN_PANEL_ORIGINS');

/** Refresh and logout of the administrator session: cookie + Origin allow-list + X-CSRF-Guard. */
@Controller('api/v1/admin/auth')
export class AdminSessionHttpController {
  constructor(
    @Inject(AdminRefreshApplication)
    private readonly refresh: AdminRefreshApplication,
    @Inject(AdminSessionRefresh)
    private readonly sessions: AdminSessionRefresh,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
    @Inject(ADMIN_PANEL_ORIGINS)
    private readonly origins: readonly string[],
  ) {}

  @Post('refresh')
  async renew(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.handle(
      request,
      response,
      'admin_refresh',
      key,
      async (token, id) => {
        const result = await this.refresh.refresh(token, key, id);
        if (result.status === 200) {
          const { session, cookie } = splitAdminSession(
            result.body,
            new Date(),
          );
          response.setHeader('Set-Cookie', cookie);
          return { ...result, body: session as never };
        }
        return result;
      },
    );
  }

  @Post('logout')
  async logout(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.handle(
      request,
      response,
      'admin_logout',
      key,
      async (token, id) => {
        const closed = await this.sessions.logout(token, id);
        if (closed === 'rejected')
          return { status: 401, body: { code: 'AUTHENTICATION_REQUIRED' } };
        return { status: 204, body: null as never };
      },
    );
  }

  private async handle(
    request: Request,
    response: Response,
    operation: RateLimitedOperation,
    key: unknown,
    work: (token: string, requestId: string) => Promise<AuthResponseResult>,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (!isAllowedAdminBrowserRequest(request.headers, this.origins))
        return sendAuthResult(response, requestId, {
          status: 403,
          body: { code: 'CSRF_REJECTED' },
        });
      const parsedKey = parseRegistrationIdempotencyKey(key);
      if (!parsedKey.ok)
        return sendAuthResult(response, requestId, {
          status: 400,
          body: { code: parsedKey.reason },
        });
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
      const token = readAdminRefreshCookie(request.headers.cookie);
      if (token === null) return this.unauthenticated(response, requestId);
      const result = await work(token, requestId);
      if (result.status === 401)
        return this.unauthenticated(response, requestId, result);
      if (result.status === 204) {
        response.setHeader('Idempotency-Replayed', 'false');
        response.setHeader('Set-Cookie', expiredAdminRefreshCookie());
        return response.status(204).send();
      }
      return sendAuthResult(response, requestId, result);
    } catch {
      return sendAuthResult(response, requestId, {
        status: 500,
        body: { code: 'INTERNAL_ERROR' },
      });
    }
  }

  /** A refused cookie is useless: the browser is told to drop it. */
  private unauthenticated(
    response: Response,
    requestId: string,
    result?: AuthResponseResult,
  ) {
    response.setHeader('Set-Cookie', expiredAdminRefreshCookie());
    return sendAuthResult(
      response,
      requestId,
      result ?? { status: 401, body: { code: 'AUTHENTICATION_REQUIRED' } },
    );
  }
}
