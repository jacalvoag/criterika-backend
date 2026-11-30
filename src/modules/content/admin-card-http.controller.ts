import {
  Body,
  Controller,
  Get,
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
import { parseReasonBody } from '../security/admin-request.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { parseCardInput } from './admin-card-request.js';
import { laterStagesBlocked, type AdminCardView } from './admin-card-view.js';
import {
  AdminCardService,
  type CardWriteResult,
} from './admin-card.service.js';
import { levelEtag } from './admin-level-view.js';

/** Contract gap: AdminCard has no field for the warning, so it travels in this header. */
export const ADMIN_WARNING_HEADER = 'X-Admin-Warning';
export const LATER_STAGES_WARNING = 'LATER_STAGES_UNREACHABLE';

type Action = 'publish' | 'disable' | 'enable';

/**
 * The eight administrative card operations (ADMIN_MANAGE). Reads carry the
 * version of the card as ETag; the PUT is guarded by the unit's version and
 * answers with the card's; the other writes are guarded by the card's.
 */
@Controller('api/v1/admin')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminCardHttpController {
  constructor(
    @Inject(AdminCardService) private readonly service: AdminCardService,
  ) {}

  @Get('units/:unitId/card')
  @RegistrationRateLimited('admin_card_unit_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async ofUnit(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('unitId') unitId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(unitId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.read(
      response,
      requestId,
      await this.service.getByUnit(admin, requestId, unitId.toLowerCase()),
    );
  }

  @Put('units/:unitId/card')
  @RegistrationRateLimited('admin_card_save')
  @RequireAdminPermission('ADMIN_MANAGE')
  async save(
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
    const fields = parseCardInput(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.save(admin, {
        unitId: pre.id,
        fields: fields.value,
        expectedVersion: pre.version,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Get('cards/:cardId')
  @RegistrationRateLimited('admin_card_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('cardId') cardId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(cardId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.read(
      response,
      requestId,
      await this.service.get(admin, requestId, cardId.toLowerCase()),
    );
  }

  @Post('cards/:cardId/publish')
  @RegistrationRateLimited('admin_card_publish')
  @RequireAdminPermission('ADMIN_MANAGE')
  publish(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('cardId') cardId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'publish',
      admin,
      request,
      response,
      cardId,
      key,
      ifMatch,
      body,
    );
  }

  @Post('cards/:cardId/disable')
  @RegistrationRateLimited('admin_card_disable')
  @RequireAdminPermission('ADMIN_MANAGE')
  disable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('cardId') cardId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'disable',
      admin,
      request,
      response,
      cardId,
      key,
      ifMatch,
      body,
    );
  }

  @Post('cards/:cardId/enable')
  @RegistrationRateLimited('admin_card_enable')
  @RequireAdminPermission('ADMIN_MANAGE')
  enable(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('cardId') cardId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.reasoned(
      'enable',
      admin,
      request,
      response,
      cardId,
      key,
      ifMatch,
      body,
    );
  }

  @Post('cards/:cardId/evolutions/:stage/disable')
  @RegistrationRateLimited('admin_evolution_disable')
  @RequireAdminPermission('ADMIN_MANAGE')
  disableStage(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('cardId') cardId: string,
    @Param('stage') stage: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.staged(
      false,
      admin,
      request,
      response,
      cardId,
      stage,
      key,
      ifMatch,
      body,
    );
  }

  @Post('cards/:cardId/evolutions/:stage/enable')
  @RegistrationRateLimited('admin_evolution_enable')
  @RequireAdminPermission('ADMIN_MANAGE')
  enableStage(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('cardId') cardId: string,
    @Param('stage') stage: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    return this.staged(
      true,
      admin,
      request,
      response,
      cardId,
      stage,
      key,
      ifMatch,
      body,
    );
  }

  private async reasoned(
    action: Action,
    admin: VerifiedAdmin,
    request: Request,
    response: Response,
    cardId: string,
    key: unknown,
    ifMatch: unknown,
    body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      cardId,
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

  private async staged(
    enable: boolean,
    admin: VerifiedAdmin,
    request: Request,
    response: Response,
    cardId: string,
    stage: string,
    key: unknown,
    ifMatch: unknown,
    body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(
      request,
      response,
      requestId,
      cardId,
      key,
      ifMatch,
      true,
    );
    if (!pre) return;
    if (!/^[1-3]$/.test(stage))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const reason = parseReasonBody(body);
    if (!reason.ok) return this.problem(response, requestId, reason.reason);
    const input = {
      id: pre.id,
      stage: Number(stage),
      motivo: reason.value,
      expectedVersion: pre.version,
      key: pre.key,
      requestId,
    };
    const result = enable
      ? await this.service.enableStage(admin, input)
      : await this.service.disableStage(admin, input);
    if (
      !enable &&
      result.kind === 'saved' &&
      result.body &&
      laterStagesBlocked(result.body, input.stage)
    )
      response.setHeader(ADMIN_WARNING_HEADER, LATER_STAGES_WARNING);
    return this.answer(response, requestId, result);
  }

  private read(
    response: Response,
    requestId: string,
    result:
      | { kind: 'ok'; value: AdminCardView }
      | { kind: 'rejected'; code: AdminProblemCode },
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    response.setHeader('ETag', levelEtag(result.value.version));
    return sendAdminJson(response, 200, result.value);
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
    result: CardWriteResult,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    const body = result.body as { version?: number } | null;
    if (typeof body?.version === 'number')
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
