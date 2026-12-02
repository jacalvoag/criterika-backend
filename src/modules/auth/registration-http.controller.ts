import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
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
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RegistrationApplication } from './registration-application.js';
import {
  sendAuthResult,
  type AuthResponseResult,
} from './auth-http-response.js';

export type RateLimitedOperation =
  | 'documents'
  | 'start'
  | 'resend'
  | 'verify'
  | 'login'
  | 'refresh'
  | 'reauthentication'
  | 'password_change'
  | 'recovery_request'
  | 'recovery'
  | 'admin_challenge'
  | 'admin_resend'
  | 'admin_verify'
  | 'admin_refresh'
  | 'admin_logout'
  | 'session_list'
  | 'session_revoke'
  | 'profile_get'
  | 'profile_update'
  | 'email_confirmation'
  | 'acceptance_list'
  | 'acceptance_create'
  | 'learning_path'
  | 'admin_legal_list'
  | 'admin_legal_detail'
  | 'admin_legal_draft_create'
  | 'admin_legal_draft_replace'
  | 'audit_list'
  | 'audit_detail'
  | 'maintenance_status'
  | 'admin_me'
  | 'admin_dashboard'
  | 'dictionary_list'
  | 'dictionary_detail'
  | 'collection_list'
  | 'collection_detail'
  | 'admin_term_list'
  | 'admin_term_detail'
  | 'admin_term_create'
  | 'admin_term_patch'
  | 'admin_term_publish'
  | 'admin_term_disable'
  | 'admin_term_enable'
  | 'admin_term_delete'
  | 'admin_unit_list'
  | 'admin_unit_detail'
  | 'admin_unit_create'
  | 'admin_unit_reorder'
  | 'admin_unit_patch'
  | 'admin_unit_delete'
  | 'admin_unit_publish'
  | 'admin_unit_disable'
  | 'admin_unit_enable'
  | 'admin_media_upload'
  | 'admin_media_delete'
  | 'admin_level_list'
  | 'admin_level_detail'
  | 'admin_level_create'
  | 'admin_level_reorder'
  | 'admin_level_patch'
  | 'admin_level_delete'
  | 'admin_level_publish'
  | 'admin_level_disable'
  | 'admin_level_enable'
  | 'admin_activity_list'
  | 'admin_activity_detail'
  | 'admin_activity_create'
  | 'admin_activity_reorder'
  | 'admin_activity_patch'
  | 'admin_activity_delete'
  | 'admin_card_unit_detail'
  | 'admin_card_save'
  | 'admin_card_detail'
  | 'admin_card_publish'
  | 'admin_card_disable'
  | 'admin_card_enable'
  | 'admin_evolution_disable'
  | 'admin_evolution_enable'
  | 'admin_board_generate'
  | 'admin_board_approve'
  | 'admin_player_list'
  | 'admin_player_detail'
  | 'admin_player_gem_movements'
  | 'admin_player_personal_access'
  | 'admin_player_legal_acceptance_access'
  | 'admin_player_gem_adjust'
  | 'admin_player_xp_adjust'
  | 'admin_player_life_adjust'
  | 'admin_player_progress_correct'
  | 'admin_privacy_list'
  | 'admin_privacy_detail'
  | 'admin_privacy_identity'
  | 'admin_privacy_message'
  | 'admin_privacy_extension'
  | 'admin_privacy_resolve'
  | 'admin_privacy_execute'
  | 'admin_privacy_execution'
  | 'admin_privacy_export'
  | 'admin_legal_publish'
  | 'admin_sanction_list'
  | 'admin_sanction_detail'
  | 'admin_case_list'
  | 'admin_case_detail'
  | 'admin_sanction_create'
  | 'admin_sanction_revoke'
  | 'admin_case_resolve';

export const REGISTRATION_RATE_LIMITER = Symbol('REGISTRATION_RATE_LIMITER');

/** The limiter is supplied by the application composition. */
export interface RegistrationRateLimiter {
  check(
    ip: string,
    operation: RateLimitedOperation,
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
}

type ResponseResult = AuthResponseResult;

@Controller('api/v1')
export class RegistrationHttpController {
  constructor(
    @Inject(RegistrationApplication)
    private readonly application: RegistrationApplication,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  @Get('legal/documents/current')
  async documents(@Req() request: Request, @Res() response: Response) {
    return this.handle(request, response, 'documents', () =>
      this.application.getCurrentDocuments(),
    );
  }

  @Post('auth/registrations')
  async start(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const acceptedAt = new Date();
    return this.handle(request, response, 'start', (ip, requestId) =>
      this.application.start(body, key, acceptedAt, ip, requestId),
    );
  }

  @Post('auth/registrations/:registrationId/resend')
  async resend(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Param('registrationId') registrationId: string,
  ) {
    return this.handle(request, response, 'resend', (_ip, requestId) =>
      this.application.resend(registrationId, key, requestId),
    );
  }

  @Post('auth/registrations/:registrationId/verify')
  async verify(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Param('registrationId') registrationId: string,
    @Body() body: unknown,
  ) {
    return this.handle(request, response, 'verify', (_ip, requestId) =>
      this.application.verify(registrationId, key, body, requestId),
    );
  }

  private async handle(
    request: Request,
    response: Response,
    operation: RateLimitedOperation,
    work: (ip: string, requestId: string) => Promise<ResponseResult>,
  ) {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    try {
      // Express ignores forwarding headers unless explicitly configured to trust a proxy.
      const ip = request.ip;
      if (!ip || isIP(ip) === 0)
        throw new Error('Dirección de conexión no disponible.');
      const limit = await this.limiter.check(ip, operation);
      if (!limit.allowed) {
        if (
          !Number.isInteger(limit.retryAfterSeconds) ||
          limit.retryAfterSeconds < 1 ||
          limit.retryAfterSeconds > 86400
        ) {
          throw new RangeError('Tiempo de espera inválido.');
        }
        return this.send(response, requestId, {
          status: 429,
          body: {
            code: 'RATE_LIMITED',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
        });
      }
      return this.send(response, requestId, await work(ip, requestId));
    } catch {
      return this.send(response, requestId, {
        status: 500,
        body: { code: 'INTERNAL_ERROR' },
      });
    }
  }

  private send(response: Response, requestId: string, result: ResponseResult) {
    return sendAuthResult(response, requestId, result);
  }
}
