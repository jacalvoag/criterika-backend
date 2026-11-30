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
import { AuthenticatedProblemFilter } from '../auth/authenticated-problem.filter.js';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import {
  RegistrationRateLimitGuard,
  RegistrationRateLimited,
} from '../auth/registration-rate-limit.guard.js';
import {
  CurrentAdmin,
  RequireAdminPermission,
} from '../security/admin-auth.guard.js';
import {
  adminWritePreconditions,
  beginAdminResponse,
  sendAdminJson,
  sendAdminProblem,
  UUID,
  type AdminProblemCode,
} from '../security/admin-http.js';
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
    const pre = this.pre(
      request,
      response,
      requestId,
      undefined,
      key,
      undefined,
      true,
    );
    if (!pre) return;
    const fields = parseTermBody(body, true);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.create(admin, {
        fields: fields.value,
        key: pre.key,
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
    const pre = this.pre(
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
    const pre = this.pre(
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
    const pre = this.pre(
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

  private pre(
    request: Request,
    response: Response,
    requestId: string,
    termId: string | undefined,
    key: unknown,
    ifMatch: unknown,
    withBody: boolean,
  ) {
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      ...(termId === undefined ? {} : { id: termId }),
      ifMatch,
      requireIfMatch: termId !== undefined,
      hasId: termId !== undefined,
      hasBody: withBody,
    });
    return (
      pre && { key: pre.key, id: pre.id ?? '', version: pre.version ?? 0n }
    );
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
    return sendAdminJson(response, status, payload);
  }

  private begin(response: Response): string {
    return beginAdminResponse(response);
  }

  private problem(
    response: Response,
    requestId: string,
    code: AdminProblemCode,
  ) {
    return sendAdminProblem(response, requestId, code);
  }
}
