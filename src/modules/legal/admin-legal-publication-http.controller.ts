import {
  Body,
  Controller,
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
import {
  RegistrationRateLimitGuard,
  RegistrationRateLimited,
} from '../auth/registration-rate-limit.guard.js';
import { parseReasonInput } from '../moderation/admin-moderation-request.js';
import { CurrentAdmin } from '../security/admin-auth.guard.js';
import { RequireSensitiveAdminPermission } from '../security/admin-recent-identity.guard.js';
import {
  adminWritePreconditions,
  beginAdminResponse,
  sendAdminJson,
  sendAdminProblem,
} from '../security/admin-http.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminLegalPublicationService } from './admin-legal-publication.service.js';
import { legalDocumentEtag } from './admin-legal-view.js';

/**
 * POST /admin/legal/documents/{documentVersionId}/publish (ADMIN_MANAGE and a
 * confirmation of identity of this session within the last five minutes).
 */
@Controller('api/v1/admin/legal/documents')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminLegalPublicationHttpController {
  constructor(
    @Inject(AdminLegalPublicationService)
    private readonly service: AdminLegalPublicationService,
  ) {}

  @Post(':documentVersionId/publish')
  @RegistrationRateLimited('admin_legal_publish')
  @RequireSensitiveAdminPermission('ADMIN_MANAGE')
  async publish(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('documentVersionId') id: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
    @Body() body: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id,
      ifMatch,
      requireIfMatch: true,
      hasId: true,
      hasBody: true,
    });
    if (!pre) return;
    const fields = parseReasonInput(body);
    if (!fields.ok) return sendAdminProblem(response, requestId, fields.reason);
    const result = await this.service.publish(admin, {
      id: pre.id!,
      key: pre.key,
      requestId,
      expectedVersion: pre.version!,
      motivo: fields.value.motivo,
    });
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    const version = result.body?.versionRecurso;
    if (typeof version === 'number')
      response.setHeader('ETag', legalDocumentEtag(version));
    return sendAdminJson(response, result.status, result.body);
  }
}
