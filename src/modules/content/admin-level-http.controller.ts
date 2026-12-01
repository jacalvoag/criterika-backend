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
import { parseOrderedIds, parseReasonBody } from '../security/admin-request.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { parseLevelInput, parseLevelUpdate } from './admin-level-request.js';
import { levelEtag } from './admin-level-view.js';
import {
  AdminLevelService,
  type AdminLevelsView,
  type LevelWriteResult,
} from './admin-level.service.js';

/**
 * The nine administrative level operations (ADMIN_MANAGE). Under a unit the
 * list and the order carry the version of the unit; a level carries its own.
 */
@Controller('api/v1/admin')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminLevelHttpController {
  constructor(
    @Inject(AdminLevelService) private readonly service: AdminLevelService,
  ) {}

  @Get('units/:unitId/levels')
  @RegistrationRateLimited('admin_level_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(unitId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.listByUnit(
      admin,
      requestId,
      unitId.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', levelEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  @Post('units/:unitId/levels')
  @RegistrationRateLimited('admin_level_create')
  @RequireAdminPermission('ADMIN_MANAGE')
  async create(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      unitId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    const fields = parseLevelInput(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.create(admin, {
        unitId: pre.id,
        fields: fields.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Post('units/:unitId/levels/order')
  @RegistrationRateLimited('admin_level_reorder')
  @RequireAdminPermission('ADMIN_MANAGE')
  async reorder(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      unitId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    const ids = parseOrderedIds(body);
    if (!ids.ok) return this.problem(response, requestId, ids.reason);
    const result = await this.service.reorder(admin, {
      unitId: pre.id,
      ids: ids.value,
      expectedVersion: pre.version,
      key: pre.key,
      requestId,
    });
    if (result.kind === 'saved')
      response.setHeader(
        'ETag',
        levelEtag((result.body as AdminLevelsView).version),
      );
    return this.answer(response, requestId, result);
  }

  @Get('levels/:levelId')
  @RegistrationRateLimited('admin_level_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(levelId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.get(
      admin,
      requestId,
      levelId.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', levelEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  @Patch('levels/:levelId')
  @RegistrationRateLimited('admin_level_patch')
  @RequireAdminPermission('ADMIN_MANAGE')
  async patch(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      levelId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    const changes = parseLevelUpdate(body);
    if (!changes.ok) return this.problem(response, requestId, changes.reason);
    return this.answer(
      response,
      requestId,
      await this.service.update(admin, {
        id: pre.id,
        changes: changes.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Delete('levels/:levelId')
  @RegistrationRateLimited('admin_level_delete')
  @RequireAdminPermission('ADMIN_MANAGE')
  async remove(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      levelId,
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

  @Post('levels/:levelId/publish')
  @RegistrationRateLimited('admin_level_publish')
  @RequireAdminPermission('ADMIN_MANAGE')
  publish(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'publish',
      admin,
      request,
      response,
      levelId,
      key,
      ifMatch,
      body,
    );
  }

  @Post('levels/:levelId/disable')
  @RegistrationRateLimited('admin_level_disable')
  @RequireAdminPermission('ADMIN_MANAGE')
  disable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'disable',
      admin,
      request,
      response,
      levelId,
      key,
      ifMatch,
      body,
    );
  }

  @Post('levels/:levelId/enable')
  @RegistrationRateLimited('admin_level_enable')
  @RequireAdminPermission('ADMIN_MANAGE')
  enable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'enable',
      admin,
      request,
      response,
      levelId,
      key,
      ifMatch,
      body,
    );
  }

  private async reasoned(
    action: 'publish' | 'disable' | 'enable',
    admin: VerifiedAdmin,
    request: Request,
    response: Response,
    levelId: string,
    key: unknown,
    ifMatch: unknown,
    body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      levelId,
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
    id: string,
    key: unknown,
    ifMatch: unknown,
    withBody: boolean,
  ) {
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
      requireIfMatch: true,
      hasId: true,
      hasBody: withBody,
    });
    return pre && { key: pre.key, id: pre.id!, version: pre.version! };
  }

  private answer(
    response: Response,
    requestId: string,
    result: LevelWriteResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    if (result.body === null) return response.status(204).end();
    const level = result.body as { version?: number };
    if (!response.hasHeader('ETag') && typeof level.version === 'number')
      response.setHeader('ETag', levelEtag(level.version));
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
