import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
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
import { RequireSensitiveAdminPermission } from '../security/admin-recent-identity.guard.js';
import {
  adminWritePreconditions,
  beginAdminResponse,
  sendAdminJson,
  sendAdminProblem,
  UUID,
  type AdminProblemCode,
} from '../security/admin-http.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { parseReasonInput } from '../moderation/admin-moderation-request.js';
import {
  ADMIN_PRIVACY_QUERY_FIELDS,
  parseExtension,
  parseIdentityCheck,
  parseMessage,
  parsePrivacyQuery,
  parseResolution,
} from './admin-privacy-request.js';
import {
  AdminPrivacyService,
  privacyEtag,
  type PrivacyReadResult,
  type PrivacyWriteResult,
} from './admin-privacy.service.js';

/**
 * The nine privacy operations (ADMIN_PRIVACY). Resolving, executing and the
 * export also require a confirmation of identity of this session within the
 * last five minutes. The author is always the verified administrator.
 */
@Controller('api/v1/admin/privacy')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminPrivacyHttpController {
  constructor(
    @Inject(AdminPrivacyService) private readonly service: AdminPrivacyService,
  ) {}

  @Get('requests')
  @RegistrationRateLimited('admin_privacy_list')
  @RequireAdminPermission('ADMIN_PRIVACY')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = beginAdminResponse(response);
    if (requestHasUndeclaredInput(request, ADMIN_PRIVACY_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parsePrivacyQuery(request.query as Record<string, unknown>);
    if (!query.ok) return this.problem(response, requestId, query.reason);
    return this.read(
      response,
      requestId,
      await this.service.listRequests(admin, requestId, query.value),
    );
  }

  @Get('requests/:requestId')
  @RegistrationRateLimited('admin_privacy_detail')
  @RequireAdminPermission('ADMIN_PRIVACY')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(id) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.readWithEtag(
      response,
      requestId,
      await this.service.getRequest(admin, requestId, id.toLowerCase()),
    );
  }

  @Post('requests/:requestId/identity-checks')
  @RegistrationRateLimited('admin_privacy_identity')
  @RequireAdminPermission('ADMIN_PRIVACY')
  async identityCheck(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.preconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
    });
    if (!pre) return;
    const fields = parseIdentityCheck(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.recordIdentityCheck(admin, {
        id: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        fields: fields.value,
      }),
    );
  }

  @Post('requests/:requestId/messages')
  @RegistrationRateLimited('admin_privacy_message')
  @RequireAdminPermission('ADMIN_PRIVACY')
  async message(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.preconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
    });
    if (!pre) return;
    const fields = parseMessage(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.sendMessage(admin, {
        id: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        fields: fields.value,
      }),
    );
  }

  @Post('requests/:requestId/extensions')
  @RegistrationRateLimited('admin_privacy_extension')
  @RequireAdminPermission('ADMIN_PRIVACY')
  async extension(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.preconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
    });
    if (!pre) return;
    const fields = parseExtension(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.extendDeadline(admin, {
        id: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        fields: fields.value,
      }),
    );
  }

  @Post('requests/:requestId/resolutions')
  @RegistrationRateLimited('admin_privacy_resolve')
  @RequireSensitiveAdminPermission('ADMIN_PRIVACY')
  async resolve(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.preconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
    });
    if (!pre) return;
    const fields = parseResolution(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.resolve(admin, {
        id: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        fields: fields.value,
      }),
    );
  }

  @Post('requests/:requestId/executions')
  @RegistrationRateLimited('admin_privacy_execute')
  @RequireSensitiveAdminPermission('ADMIN_PRIVACY')
  async execute(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.preconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
    });
    if (!pre) return;
    const fields = parseReasonInput(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.execute(admin, {
        id: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        motivo: fields.value.motivo,
      }),
    );
  }

  @Get('executions/:privacyExecutionId')
  @RegistrationRateLimited('admin_privacy_execution')
  @RequireAdminPermission('ADMIN_PRIVACY')
  async execution(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('privacyExecutionId') id: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(id) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.read(
      response,
      requestId,
      await this.service.getExecution(admin, requestId, id.toLowerCase()),
    );
  }

  @Get('requests/:requestId/export')
  @RegistrationRateLimited('admin_privacy_export')
  @RequireSensitiveAdminPermission('ADMIN_PRIVACY')
  async export(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('requestId') id: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(id) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.exportCase(
      admin,
      requestId,
      id.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="criterika-datos-${result.at.toISOString().slice(0, 10)}.json"`,
    );
    return sendAdminJson(response, 200, result.data);
  }

  private preconditions(
    request: Request,
    response: Response,
    requestId: string,
    options: { key: unknown; id: string; ifMatch: unknown },
  ) {
    return adminWritePreconditions(request, response, requestId, {
      key: options.key,
      id: options.id,
      ifMatch: options.ifMatch,
      requireIfMatch: true,
      hasId: true,
      hasBody: true,
    });
  }

  private read(
    response: Response,
    requestId: string,
    result: PrivacyReadResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return sendAdminJson(response, 200, result.value);
  }

  private readWithEtag(
    response: Response,
    requestId: string,
    result: PrivacyReadResult<{ version: number }>,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', privacyEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  private answer(
    response: Response,
    requestId: string,
    result: PrivacyWriteResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    const version = (result.body as { version?: unknown } | null)?.version;
    if (typeof version === 'number')
      response.setHeader('ETag', privacyEtag(version));
    return sendAdminJson(response, result.status, result.body);
  }

  private problem(
    response: Response,
    requestId: string,
    code: AdminProblemCode,
  ) {
    return sendAdminProblem(response, requestId, code);
  }
}
