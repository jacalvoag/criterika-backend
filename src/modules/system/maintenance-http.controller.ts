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
import { MaintenanceQueryService } from './maintenance-query.service.js';

/**
 * GET /admin/maintenance/status. Read-only; no parameters or body. The address
 * limit runs before the administrator guards. The body is written with end()
 * so Express never answers 304 to If-None-Match.
 */
@Controller('api/v1/admin/maintenance/status')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class MaintenanceHttpController {
  constructor(
    @Inject(MaintenanceQueryService)
    private readonly service: MaintenanceQueryService,
  ) {}

  @Get()
  @RegistrationRateLimited('maintenance_status')
  @RequireAdminPermission('ADMIN_AUDIT_READ')
  async status(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    if (requestHasUndeclaredInput(request, []))
      return sendAuthResult(response, requestId, {
        status: 400,
        body: { code: 'INVALID_REQUEST' },
      });
    const result = await this.service.get(admin, requestId);
    if (result.kind === 'rejected') {
      // Every 401 of an authenticated resource carries the Bearer challenge.
      response.setHeader('WWW-Authenticate', 'Bearer');
      return sendAuthResult(response, requestId, {
        status: 401,
        body: { code: result.code },
      });
    }
    return response
      .status(200)
      .type('application/json')
      .end(JSON.stringify(result.status));
  }
}
