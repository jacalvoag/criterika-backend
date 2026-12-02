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
  ADMIN_PLAYER_PAGE_FIELDS,
  ADMIN_PLAYER_QUERY_FIELDS,
  MAX_GEM_ADJUSTMENT,
  MAX_LIFE_ADJUSTMENT,
  parseAdjustment,
  parseAdminPlayerPage,
  parseAdminPlayerQuery,
  parseProgressCorrection,
  parseSensitiveAccess,
  parseLegalAcceptanceAccess,
  type AdjustmentFields,
} from './admin-player-request.js';
import {
  AdminPlayerService,
  type PlayerReadResult,
  type PlayerWriteResult,
} from './admin-player.service.js';

/**
 * The eight administrative player operations (ADMIN_MANAGE). The reads are
 * plain; the five writes also require a confirmation of identity of this
 * session within the last five minutes and carry the Idempotency-Key. The
 * author of every change is the verified administrator.
 */
@Controller('api/v1/admin/players')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminPlayerHttpController {
  constructor(
    @Inject(AdminPlayerService) private readonly service: AdminPlayerService,
  ) {}

  @Get()
  @RegistrationRateLimited('admin_player_list')
  @RequireAdminPermission('ADMIN_MANAGE')
  async list(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const requestId = beginAdminResponse(response);
    if (requestHasUndeclaredInput(request, ADMIN_PLAYER_QUERY_FIELDS))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parseAdminPlayerQuery(
      request.query as Record<string, unknown>,
    );
    if (!query.ok) return this.problem(response, requestId, query.reason);
    return this.read(
      response,
      requestId,
      await this.service.list(admin, requestId, query.value),
    );
  }

  @Get(':playerId')
  @RegistrationRateLimited('admin_player_detail')
  @RequireAdminPermission('ADMIN_MANAGE')
  async detail(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (!UUID.test(playerId) || requestHasUndeclaredInput(request, []))
      return this.problem(response, requestId, 'INVALID_REQUEST');
    return this.read(
      response,
      requestId,
      await this.service.get(admin, requestId, playerId.toLowerCase()),
    );
  }

  @Get(':playerId/gem-movements')
  @RegistrationRateLimited('admin_player_gem_movements')
  @RequireAdminPermission('ADMIN_MANAGE')
  async movements(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
  ) {
    const requestId = beginAdminResponse(response);
    if (
      !UUID.test(playerId) ||
      requestHasUndeclaredInput(request, ADMIN_PLAYER_PAGE_FIELDS)
    )
      return this.problem(response, requestId, 'INVALID_REQUEST');
    const query = parseAdminPlayerPage(
      request.query as Record<string, unknown>,
    );
    if (!query.ok) return this.problem(response, requestId, query.reason);
    return this.read(
      response,
      requestId,
      await this.service.movements(
        admin,
        requestId,
        playerId.toLowerCase(),
        query.value,
      ),
    );
  }

  @Post(':playerId/personal-data-accesses')
  @RegistrationRateLimited('admin_player_personal_access')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async personalAccess(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(request, response, requestId, playerId, key);
    if (!pre) return;
    const fields = parseSensitiveAccess(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.accessPersonalData(admin, {
        ...pre,
        requestId,
        fields: fields.value,
      }),
    );
  }

  @Post(':playerId/legal-acceptance-accesses')
  @RegistrationRateLimited('admin_player_legal_acceptance_access')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async legalAcceptances(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(request, response, requestId, playerId, key);
    if (!pre) return;
    const fields = parseLegalAcceptanceAccess(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.accessLegalAcceptances(admin, {
        ...pre,
        requestId,
        fields: fields.value,
      }),
    );
  }

  @Post(':playerId/gem-adjustments')
  @RegistrationRateLimited('admin_player_gem_adjust')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async gems(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.adjustment(admin, request, response, playerId, key, body, {
      max: MAX_GEM_ADJUSTMENT,
      run: (input) => this.service.adjustGems(admin, input),
    });
  }

  @Post(':playerId/xp-adjustments')
  @RegistrationRateLimited('admin_player_xp_adjust')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async xp(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.adjustment(admin, request, response, playerId, key, body, {
      max: MAX_GEM_ADJUSTMENT,
      run: (input) => this.service.adjustXp(admin, input),
    });
  }

  @Post(':playerId/life-adjustments')
  @RegistrationRateLimited('admin_player_life_adjust')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async lives(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    return this.adjustment(admin, request, response, playerId, key, body, {
      max: MAX_LIFE_ADJUSTMENT,
      run: (input) => this.service.adjustLives(admin, input),
    });
  }

  @Post(':playerId/progress-corrections')
  @RegistrationRateLimited('admin_player_progress_correct')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async progress(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('playerId') playerId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(request, response, requestId, playerId, key);
    if (!pre) return;
    const fields = parseProgressCorrection(body);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await this.service.correctProgress(admin, {
        ...pre,
        requestId,
        fields: fields.value,
      }),
    );
  }

  private async adjustment(
    _admin: VerifiedAdmin,
    request: Request,
    response: Response,
    playerId: string,
    key: unknown,
    body: unknown,
    options: {
      max: number;
      run: (input: {
        playerId: string;
        key: string;
        requestId: string;
        fields: AdjustmentFields;
      }) => Promise<PlayerWriteResult<unknown>>;
    },
  ) {
    const requestId = beginAdminResponse(response);
    const pre = this.pre(request, response, requestId, playerId, key);
    if (!pre) return;
    const fields = parseAdjustment(body, options.max);
    if (!fields.ok) return this.problem(response, requestId, fields.reason);
    return this.answer(
      response,
      requestId,
      await options.run({ ...pre, requestId, fields: fields.value }),
    );
  }

  private pre(
    request: Request,
    response: Response,
    requestId: string,
    playerId: string,
    key: unknown,
  ) {
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id: playerId,
      requireIfMatch: false,
      hasId: true,
      hasBody: true,
    });
    return pre && { playerId: pre.id!, key: pre.key };
  }

  private read(
    response: Response,
    requestId: string,
    result: PlayerReadResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return this.problem(response, requestId, result.code);
    return sendAdminJson(response, 200, result.value);
  }

  private answer(
    response: Response,
    requestId: string,
    result: PlayerWriteResult<unknown>,
  ) {
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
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
