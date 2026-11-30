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
import {
  isPlainObject,
  parseOrderedIds,
  UUID_PATTERN,
} from '../security/admin-request.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import {
  parseActivityInput,
  parseActivityUpdate,
} from './admin-activity-content.js';
import {
  AdminActivityService,
  type ActivityWriteResult,
  type AdminActivitiesView,
  type GeneratedBoardView,
} from './admin-activity.service.js';
import { levelEtag } from './admin-level-view.js';

/**
 * The eight administrative activity and board operations (ADMIN_MANAGE). The
 * list and the order carry the version of the level; an activity carries its
 * own. A generation answers with the BoardGeneration of the contract and the
 * new version of the activity in its ETag.
 */
@Controller('api/v1/admin')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminActivityHttpController {
  constructor(
    @Inject(AdminActivityService)
    private readonly service: AdminActivityService,
  ) {}

  @Get('levels/:levelId/activities')
  @RegistrationRateLimited('admin_activity_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('levelId') levelId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(levelId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.listByLevel(
      admin,
      requestId,
      levelId.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', levelEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  @Post('levels/:levelId/activities')
  @RegistrationRateLimited('admin_activity_create')
  @RequireAdminPermission('ADMIN_MANAGE')
  async create(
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
    const input = parseActivityInput(body);
    if (!input.ok)
      return sendAdminProblem(
        response,
        requestId,
        input.reason,
        input.reason === 'VALIDATION_FAILED' ? input.errors : undefined,
      );
    return this.answer(
      response,
      requestId,
      await this.service.create(admin, {
        levelId: pre.id,
        value: input.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Post('levels/:levelId/activities/order')
  @RegistrationRateLimited('admin_activity_reorder')
  @RequireAdminPermission('ADMIN_MANAGE')
  async reorder(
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
    const ids = parseOrderedIds(body);
    if (!ids.ok) return this.problem(response, requestId, ids.reason);
    const result = await this.service.reorder(admin, {
      levelId: pre.id,
      ids: ids.value,
      expectedVersion: pre.version,
      key: pre.key,
      requestId,
    });
    if (result.kind === 'saved')
      response.setHeader(
        'ETag',
        levelEtag((result.body as AdminActivitiesView).version),
      );
    return this.answer(response, requestId, result);
  }

  @Get('activities/:activityId')
  @RegistrationRateLimited('admin_activity_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('activityId') activityId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(activityId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const result = await this.service.get(
      admin,
      requestId,
      activityId.toLowerCase(),
    );
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', levelEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
  }

  @Patch('activities/:activityId')
  @RegistrationRateLimited('admin_activity_patch')
  @RequireAdminPermission('ADMIN_MANAGE')
  async patch(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('activityId') activityId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      activityId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    const changes = parseActivityUpdate(body);
    if (!changes.ok)
      return sendAdminProblem(
        response,
        requestId,
        changes.reason,
        changes.reason === 'VALIDATION_FAILED' ? changes.errors : undefined,
      );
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

  @Delete('activities/:activityId')
  @RegistrationRateLimited('admin_activity_delete')
  @RequireAdminPermission('ADMIN_MANAGE')
  async remove(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('activityId') activityId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      activityId,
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

  @Post('activities/:activityId/board-generations')
  @RegistrationRateLimited('admin_board_generate')
  @RequireAdminPermission('ADMIN_MANAGE')
  async generate(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('activityId') activityId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      activityId,
      key,
      ifMatch,
      false,
    );
    if (!pre) return;
    const result = await this.service.generate(admin, {
      id: pre.id,
      expectedVersion: pre.version,
      key: pre.key,
      requestId,
    });
    if (result.kind === 'saved' && result.body) {
      const { versionActividad, ...board } = result.body as GeneratedBoardView;
      response.setHeader('ETag', levelEtag(versionActividad));
      response.setHeader('Idempotency-Replayed', String(result.replayed));
      return sendAdminJson(response, result.status, board);
    }
    return this.answer(response, requestId, result);
  }

  @Post('activities/:activityId/board-approval')
  @RegistrationRateLimited('admin_board_approve')
  @RequireAdminPermission('ADMIN_MANAGE')
  async approve(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('activityId') activityId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      activityId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    if (
      !isPlainObject(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.generacionId !== 'string' ||
      !UUID_PATTERN.test(body.generacionId)
    )
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.answer(
      response,
      requestId,
      await this.service.approve(admin, {
        id: pre.id,
        generationId: body.generacionId.toLowerCase(),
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
    result: ActivityWriteResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    if (result.body === null) return response.status(204).end();
    const body = result.body as { version?: number };
    if (!response.hasHeader('ETag') && typeof body.version === 'number')
      response.setHeader('ETag', levelEtag(body.version));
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
