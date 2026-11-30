import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { parseProfileIfMatch } from '../accounts/player-profile-request.js';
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
  ADMIN_TERM_QUERY_FIELDS,
  parseAdminTermQuery,
  parseReasonBody,
  parseTermBody,
} from './admin-term-request.js';
import { termEtag } from './admin-term-view.js';
import {
  AdminTermService,
  type TermWriteResult,
} from './admin-term.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_PROGRESS_RETRY_SECONDS = 1;
const STATUS = {
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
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
type Code = keyof typeof STATUS;

/**
 * The eight administrative dictionary operations (ADMIN_MANAGE). The address
 * limit runs before the administrator guards; a route that forgets to declare
 * its permission is closed. Every write needs Idempotency-Key and, on an
 * existing term, a strong If-Match. Success is written with end(), never
 * json(): the strong ETag must not make Express answer a conditional header
 * with a 304.
 */
@Controller('api/v1/admin/terms')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminTermHttpController {
  constructor(
    @Inject(AdminTermService) private readonly service: AdminTermService,
  ) {}

  @Get()
  @RegistrationRateLimited('admin_term_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = this.begin(response);
    if (requestHasUndeclaredInput(request, ADMIN_TERM_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parseAdminTermQuery(request.query as Record<string, unknown>);
    if (!query.ok) return this.problem(response, requestId, query.reason);
    const result = await this.service.list(admin, requestId, query.value);
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return this.send(response, 200, result.value);
  }

  @Get(':termId')
  @RegistrationRateLimited('admin_term_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
  ) {
    const requestId = this.begin(response);
    if (!UUID.test(termId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.get(
      admin,
      requestId,
      termId.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', termEtag(result.value.version));
    return this.send(response, 200, result.value);
  }

  @Post()
  @RegistrationRateLimited('admin_term_create')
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
    const fields = parseTermBody(body, true);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.create(admin, {
        fields: fields.value,
        key: parsedKey.value,
        requestId,
      }),
    );
  }

  @Patch(':termId')
  @RegistrationRateLimited('admin_term_patch')
  @RequireAdminPermission('ADMIN_MANAGE')
  async patch(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = this.begin(response);
    const pre = this.preconditions(
      request,
      response,
      requestId,
      termId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    const fields = parseTermBody(body, false);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.patch(admin, {
        id: pre.id,
        fields: fields.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Post(':termId/publish')
  @RegistrationRateLimited('admin_term_publish')
  @RequireAdminPermission('ADMIN_MANAGE')
  publish(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'publish',
      admin,
      request,
      response,
      termId,
      key,
      ifMatch,
      body,
    );
  }

  @Post(':termId/disable')
  @RegistrationRateLimited('admin_term_disable')
  @RequireAdminPermission('ADMIN_MANAGE')
  disable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'disable',
      admin,
      request,
      response,
      termId,
      key,
      ifMatch,
      body,
    );
  }

  @Post(':termId/enable')
  @RegistrationRateLimited('admin_term_enable')
  @RequireAdminPermission('ADMIN_MANAGE')
  enable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'enable',
      admin,
      request,
      response,
      termId,
      key,
      ifMatch,
      body,
    );
  }

  @Delete(':termId')
  @RegistrationRateLimited('admin_term_delete')
  @RequireAdminPermission('ADMIN_MANAGE')
  async remove(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('termId') termId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    const requestId = this.begin(response);
    const pre = this.preconditions(
      request,
      response,
      requestId,
      termId,
      key,
      ifMatch,
      false,
    );
    if (!pre) return;
    return this.answer(
      response,
      requestId,
      await this.service.remove(admin, {
        id: pre.id,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  private async reasoned(
    action: 'publish' | 'disable' | 'enable',
    admin: VerifiedAdmin,
    request: Request,
    response: Response,
    termId: string,
    key: unknown,
    ifMatch: unknown,
    body: unknown,
  ) {
    const requestId = this.begin(response);
    const pre = this.preconditions(
      request,
      response,
      requestId,
      termId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    const reason = parseReasonBody(body);
    if (!reason.ok) return this.problem(response, requestId, reason.reason);
    return this.answer(
      response,
      requestId,
      await this.service[action](admin, {
        id: pre.id,
        motivo: reason.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  /** Key, id, If-Match and undeclared input, in that order; answers and returns null on failure. */
  private preconditions(
    request: Request,
    response: Response,
    requestId: string,
    termId: string,
    key: unknown,
    ifMatch: unknown,
    withBody: boolean,
  ) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) {
      this.problem(response, requestId, parsedKey.reason);
      return null;
    }
    if (!UUID.test(termId)) {
      this.problem(response, requestId, 'INVALID_REQUEST');
      return null;
    }
    const version = parseProfileIfMatch(ifMatch);
    if (!version.ok) {
      this.problem(response, requestId, version.reason);
      return null;
    }
    if (requestHasUndeclaredInput(request, [], withBody)) {
      this.problem(response, requestId, 'INVALID_REQUEST');
      return null;
    }
    return {
      key: parsedKey.value,
      id: termId.toLowerCase(),
      version: version.value,
    };
  }

  private answer(
    response: Response,
    requestId: string,
    result: TermWriteResult,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    if (result.term === null) return response.status(204).end();
    response.setHeader('ETag', termEtag(result.term.version));
    return this.send(response, result.status, result.term);
  }

  private send(response: Response, status: number, payload: unknown) {
    return response
      .status(status)
      .type('application/json')
      .end(JSON.stringify(payload));
  }

  private begin(response: Response): string {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    return requestId;
  }

  private problem(response: Response, requestId: string, code: Code) {
    const status = STATUS[code];
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    if (code === 'REQUEST_IN_PROGRESS')
      response.setHeader('Retry-After', String(IN_PROGRESS_RETRY_SECONDS));
    return sendAuthResult(response, requestId, { status, body: { code } });
  }
}
