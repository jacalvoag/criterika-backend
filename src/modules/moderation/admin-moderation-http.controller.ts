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
import {
  ADMIN_CASE_QUERY_FIELDS,
  ADMIN_MODERATION_PAGE_FIELDS,
  parseCaseQuery,
  parseCaseResolution,
  parseModerationPage,
  parseReasonInput,
  parseSanctionInput,
} from './admin-moderation-request.js';
import {
  AdminModerationService,
  moderationEtag,
  type ModerationReadResult,
  type ModerationWriteResult,
} from './admin-moderation.service.js';

/**
 * The seven moderation operations (ADMIN_MANAGE). Creating and lifting a
 * sanction also require a confirmation of identity of this session within
 * the last five minutes; resolving a case does not. The author is always the
 * verified administrator.
 */
@Controller('api/v1/admin')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminModerationHttpController {
  constructor(
    @Inject(AdminModerationService)
    private readonly service: AdminModerationService,
  ) {}

  @Get('players/:playerId/sanctions')
  @RegistrationRateLimited('admin_sanction_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async listSanctions(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (
      !UUID.test(playerId) ||
      requestHasUndeclaredInput(request, ADMIN_MODERATION_PAGE_FIELDS)
    )
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parseModerationPage(request.query as Record<string, unknown>);
    if (!query.ok) return this.problem(response, requestId, query.reason);
    return this.read(
      response,
      requestId,
      await this.service.listSanctions(
        admin,
        requestId,
        playerId.toLowerCase(),
        query.value,
      ),
    );
  }

  @Post('players/:playerId/sanctions')
  @RegistrationRateLimited('admin_sanction_create')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async createSanction(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id: playerId,
      requireIfMatch: false,
      hasId: true,
      hasBody: true,
    });
    if (!pre) return;
    const fields = parseSanctionInput(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.createSanction(admin, {
        playerId: pre.id!,
        key: pre.key,
        requestId,
        fields: fields.value,
      }),
    );
  }

  @Get('sanctions/:sanctionId')
  @RegistrationRateLimited('admin_sanction_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async sanction(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('sanctionId') sanctionId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(sanctionId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.readWithEtag(
      response,
      requestId,
      await this.service.getSanction(
        admin,
        requestId,
        sanctionId.toLowerCase(),
      ),
    );
  }

  @Post('sanctions/:sanctionId/revocations')
  @RegistrationRateLimited('admin_sanction_revoke')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async revoke(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('sanctionId') sanctionId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id: sanctionId,
      ifMatch,
      requireIfMatch: true,
      hasId: true,
      hasBody: true,
    });
    if (!pre) return;
    const fields = parseReasonInput(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.revokeSanction(admin, {
        sanctionId: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        fields: fields.value,
      }),
    );
  }

  @Get('review-cases')
  @RegistrationRateLimited('admin_case_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async listCases(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = beginAdminResponse(response);
    if (requestHasUndeclaredInput(request, ADMIN_CASE_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parseCaseQuery(request.query as Record<string, unknown>);
    if (!query.ok) return this.problem(response, requestId, query.reason);
    return this.read(
      response,
      requestId,
      await this.service.listCases(admin, requestId, query.value),
    );
  }

  @Get('review-cases/:caseId')
  @RegistrationRateLimited('admin_case_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async reviewCase(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('caseId') caseId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(caseId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.readWithEtag(
      response,
      requestId,
      await this.service.getCase(admin, requestId, caseId.toLowerCase()),
    );
  }

  @Post('review-cases/:caseId/resolutions')
  @RegistrationRateLimited('admin_case_resolve')
  @RequireAdminPermission('ADMIN_MANAGE')
  async resolve(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('caseId') caseId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id: caseId,
      ifMatch,
      requireIfMatch: true,
      hasId: true,
      hasBody: true,
    });
    if (!pre) return;
    const fields = parseCaseResolution(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.resolveCase(admin, {
        caseId: pre.id!,
        key: pre.key,
        requestId,
        expectedVersion: pre.version!,
        fields: fields.value,
      }),
    );
  }

  private read(
    response: Response,
    requestId: string,
    result: ModerationReadResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return sendAdminJson(response, 200, result.value);
  }

  private readWithEtag(
    response: Response,
    requestId: string,
    result: ModerationReadResult<{ version: number }>,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', moderationEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  private answer(
    response: Response,
    requestId: string,
    result: ModerationWriteResult<{ version: number }>,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    if (result.body)
      response.setHeader('ETag', moderationEtag(result.body.version));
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
