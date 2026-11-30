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
  CurrentAdmin,
  RequireAdminPermission,
} from '../security/admin-auth.guard.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminOverviewService } from './admin-overview.service.js';

/**
 * GET /admin/me (AUTH_ADMIN) and GET /admin/dashboard (ADMIN_MANAGE). The
 * address limit runs before the administrator guards; a route that forgets to
 * declare its permission is closed. Neither accepts query parameters or a
 * body, and the administrator is only the one of the verified session.
 * Responses are written with end(): there is no conditional caching, so
 * Express must not turn If-None-Match into a 304.
 */
@Controller('api/v1/admin')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminOverviewHttpController {
  constructor(
    @Inject(AdminOverviewService)
    private readonly service: AdminOverviewService,
  ) {}

  @Get('me')
  @RegistrationRateLimited('admin_me')
  @RequireAdminPermission('AUTH_ADMIN')
  async me(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 400, 'INVALID_REQUEST');
    const result = await this.service.identity(admin, requestId);
    if (result.kind === 'rejected')
      return this.unauthenticated(response, requestId);
    return this.send(response, result.value);
  }

  @Get('dashboard')
  @RegistrationRateLimited('admin_dashboard')
  @RequireAdminPermission('ADMIN_MANAGE')
  async dashboard(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 400, 'INVALID_REQUEST');
    const result = await this.service.dashboard(admin, requestId);
    if (result.kind === 'rejected')
      return this.unauthenticated(response, requestId);
    return this.send(response, result.value);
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

  private unauthenticated(response: Response, requestId: string) {
    // Every 401 of an authenticated resource carries the Bearer challenge.
    response.setHeader('WWW-Authenticate', 'Bearer');
    return this.problem(response, requestId, 401, 'AUTHENTICATION_REQUIRED');
  }

  private problem(
    response: Response,
    requestId: string,
    status: number,
    code: string,
  ) {
    return sendAuthResult(response, requestId, { status, body: { code } });
  }
}
