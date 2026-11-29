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
  CurrentAdmin,
  RequireAdminPermission,
} from '../security/admin-auth.guard.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { ADMIN_LEGAL_QUERY_FIELDS } from './admin-legal-query.js';
import { AdminLegalQueryService } from './admin-legal-query.service.js';
import { legalDocumentEtag } from './admin-legal-view.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  AUTHENTICATION_REQUIRED: 401,
  RESOURCE_NOT_FOUND: 404,
  VALIDATION_FAILED: 422,
} as const;

/**
 * GET /admin/legal/documents and /admin/legal/documents/{documentVersionId}.
 * Read-only. The address limit runs before the administrator guards; both
 * routes need ADMIN_MANAGE (a route that forgets to declare it is closed).
 * Responses are written with end(): the detail carries its strong ETag but
 * there is no conditional caching, so Express must not turn If-None-Match
 * (matching or *) into a 304.
 */
@Controller('api/v1/admin/legal/documents')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminLegalHttpController {
  constructor(
    @Inject(AdminLegalQueryService)
    private readonly service: AdminLegalQueryService,
  ) {}

  @Get()
  @RegistrationRateLimited('admin_legal_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, ADMIN_LEGAL_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.list(
      admin,
      request.query as Record<string, unknown>,
      requestId,
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return this.send(response, result.page);
  }

  @Get(':documentVersionId')
  @RegistrationRateLimited('admin_legal_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('documentVersionId') documentVersionId: string,
  ) {
    const requestId = this.begin(response);
    if (!UUID.test(documentVersionId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.get(
      admin,
      documentVersionId.toLowerCase(),
      requestId,
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader(
      'ETag',
      legalDocumentEtag(result.document.versionRecurso),
    );
    return this.send(response, result.document);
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
