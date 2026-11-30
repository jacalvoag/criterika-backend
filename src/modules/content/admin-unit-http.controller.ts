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
import {
  ADMIN_UNIT_QUERY_FIELDS,
  parseAdminUnitQuery,
  parseUnitInput,
  parseUnitUpdate,
} from './admin-unit-request.js';
import { unitEtag } from './admin-unit-view.js';
import {
  AdminUnitService,
  type AdminUnitsView,
  type UnitWriteResult,
} from './admin-unit.service.js';

/**
 * The nine administrative unit operations (ADMIN_MANAGE). The address limit
 * runs before the administrator guards; a route that forgets to declare its
 * permission is closed. Successes are written with end(), never json(): the
 * strong ETag must not make Express answer a conditional header with a 304.
 * The list and the reorder carry the catalog validator as ETag; the detail and
 * the edits carry the version of the unit.
 */
@Controller('api/v1/admin/units')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminUnitHttpController {
  constructor(
    @Inject(AdminUnitService) private readonly service: AdminUnitService,
  ) {}

  @Get()
  @RegistrationRateLimited('admin_unit_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = beginAdminResponse(response);
    if (requestHasUndeclaredInput(request, ADMIN_UNIT_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parseAdminUnitQuery(request.query as Record<string, unknown>);
    if (!query.ok) return this.problem(response, requestId, query.reason);
    const result = await this.service.list(admin, requestId, query.value);
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', unitEtag(result.value.versionCatalogo));
    return sendAdminJson(response, 200, result.value);
  }

  @Post('order')
  @RegistrationRateLimited('admin_unit_reorder')
  @RequireAdminPermission('ADMIN_MANAGE')
  async reorder(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      ifMatch,
      requireIfMatch: true,
      hasId: false,
      hasBody: true,
    });
    if (!pre) return;
    const ids = parseOrderedIds(body);
    if (!ids.ok) return this.problem(response, requestId, ids.reason);
    const result = await this.service.reorder(admin, {
      ids: ids.value,
      expectedVersion: pre.version!,
      key: pre.key,
      requestId,
    });
    if (result.kind === 'saved')
      response.setHeader(
        'ETag',
        unitEtag((result.body as AdminUnitsView).versionCatalogo),
      );
    return this.answer(response, requestId, result);
  }

  @Post()
  @RegistrationRateLimited('admin_unit_create')
  @RequireAdminPermission('ADMIN_MANAGE')
  async create(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      requireIfMatch: false,
      hasId: false,
      hasBody: true,
    });
    if (!pre) return;
    const fields = parseUnitInput(body);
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

  @Get(':unitId')
  @RegistrationRateLimited('admin_unit_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(unitId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.get(
      admin,
      requestId,
      unitId.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', unitEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  @Patch(':unitId')
  @RegistrationRateLimited('admin_unit_patch')
  @RequireAdminPermission('ADMIN_MANAGE')
  async patch(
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
    const fields = parseUnitUpdate(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.update(admin, {
        id: pre.id,
        fields: fields.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Delete(':unitId')
  @RegistrationRateLimited('admin_unit_delete')
  @RequireAdminPermission('ADMIN_MANAGE')
  async remove(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      unitId,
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

  @Post(':unitId/publish')
  @RegistrationRateLimited('admin_unit_publish')
  @RequireAdminPermission('ADMIN_MANAGE')
  publish(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'publish',
      admin,
      request,
      response,
      unitId,
      key,
      ifMatch,
      body,
    );
  }

  @Post(':unitId/disable')
  @RegistrationRateLimited('admin_unit_disable')
  @RequireAdminPermission('ADMIN_MANAGE')
  disable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'disable',
      admin,
      request,
      response,
      unitId,
      key,
      ifMatch,
      body,
    );
  }

  @Post(':unitId/enable')
  @RegistrationRateLimited('admin_unit_enable')
  @RequireAdminPermission('ADMIN_MANAGE')
  enable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'enable',
      admin,
      request,
      response,
      unitId,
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
    unitId: string,
    key: unknown,
    ifMatch: unknown,
    body: unknown,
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
    unitId: string,
    key: unknown,
    ifMatch: unknown,
    withBody: boolean,
  ) {
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id: unitId,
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
    result: UnitWriteResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    if (result.body === null) return response.status(204).end();
    const unit = result.body as { version?: number };
    if (!response.hasHeader('ETag') && typeof unit.version === 'number')
      response.setHeader('ETag', unitEtag(unit.version));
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
