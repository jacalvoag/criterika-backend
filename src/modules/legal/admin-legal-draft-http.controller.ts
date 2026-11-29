import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Headers,
  Inject,
  Param,
  Post,
  Put,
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
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
import {
  CurrentAdmin,
  RequireAdminPermission,
} from '../security/admin-auth.guard.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import {
  parseDraftIfMatch,
  parseLegalDraftBody,
} from './admin-legal-draft-request.js';
import {
  AdminLegalDraftService,
  type DraftWriteResult,
} from './admin-legal-draft.service.js';
import { legalDocumentEtag } from './admin-legal-view.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_PROGRESS_RETRY_SECONDS = 1;
const STATUS = {
  INVALID_REQUEST: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  AUTHENTICATION_REQUIRED: 401,
  RESOURCE_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  STATE_CONFLICT: 409,
  VERSION_CONFLICT: 412,
  VALIDATION_FAILED: 422,
  IF_MATCH_REQUIRED: 428,
} as const;

/**
 * POST /admin/legal/documents and PUT /admin/legal/documents/{id}: draft
 * creation and full replacement. The address limit (20 per minute per address
 * and operation, per process) runs before the administrator guards, which
 * need ADMIN_MANAGE. Success is written with end(), never json(): the strong
 * ETag must not make Express answer a conditional header with a 304.
 */
@Controller('api/v1/admin/legal/documents')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminLegalDraftHttpController {
  constructor(
    @Inject(AdminLegalDraftService)
    private readonly service: AdminLegalDraftService,
  ) {}

  @Post()
  @RegistrationRateLimited('admin_legal_draft_create')
  @RequireAdminPermission('ADMIN_MANAGE')
  async create(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = this.begin(response);
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok)
      return this.problem(response, requestId, parsedKey.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const draft = parseLegalDraftBody(body);
    if (!draft.ok) return this.problem(response, requestId, draft.reason);
    return this.answer(
      response,
      requestId,
      await this.service.create(admin, {
        draft: draft.value,
        key: parsedKey.value,
        requestId,
      }),
    );
  }

  @Put(':documentVersionId')
  @RegistrationRateLimited('admin_legal_draft_replace')
  @RequireAdminPermission('ADMIN_MANAGE')
  async replace(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('documentVersionId') documentVersionId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = this.begin(response);
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok)
      return this.problem(response, requestId, parsedKey.reason);
    if (!UUID.test(documentVersionId))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const version = parseDraftIfMatch(ifMatch);
    if (!version.ok) return this.problem(response, requestId, version.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const draft = parseLegalDraftBody(body);
    if (!draft.ok) return this.problem(response, requestId, draft.reason);
    return this.answer(
      response,
      requestId,
      await this.service.replace(admin, {
        id: documentVersionId.toLowerCase(),
        draft: draft.value,
        expectedVersion: version.value,
        key: parsedKey.value,
        requestId,
      }),
    );
  }

  private answer(
    response: Response,
    requestId: string,
    result: DraftWriteResult,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    response.setHeader(
      'ETag',
      legalDocumentEtag(result.document.versionRecurso),
    );
    return response
      .status(result.status)
      .type('application/json')
      .end(JSON.stringify(result.document));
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
    if (code === 'REQUEST_IN_PROGRESS')
      response.setHeader('Retry-After', String(IN_PROGRESS_RETRY_SECONDS));
    return sendAuthResult(response, requestId, { status, body: { code } });
  }
}
