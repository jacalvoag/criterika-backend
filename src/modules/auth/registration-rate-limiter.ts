import { createHmac, randomBytes } from 'node:crypto';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';
import type {
  RateLimitedOperation,
  RegistrationRateLimiter,
} from './registration-http.controller.js';

type Operation = RateLimitedOperation;
const WINDOW_MS = 60_000;
const GLOBAL_LIMIT = 500;
const MAX_ACTIVE_KEYS = 10_000;
const LIMITS: Record<Operation, number> = {
  documents: 60,
  start: 5,
  resend: 10,
  verify: 30,
  login: 10,
  refresh: 30,
  reauthentication: 10,
  password_change: 10,
  recovery_request: 5,
  recovery: 10,
  admin_challenge: 5,
  admin_resend: 5,
  admin_verify: 10,
  admin_refresh: 30,
  admin_logout: 30,
  session_list: 60,
  session_revoke: 20,
  profile_get: 60,
  profile_update: 20,
  email_confirmation: 10,
  acceptance_list: 60,
  acceptance_create: 20,
  learning_path: 60,
  admin_legal_list: 60,
  admin_legal_detail: 60,
  admin_legal_draft_create: 20,
  admin_legal_draft_replace: 20,
  audit_list: 60,
  audit_detail: 60,
  maintenance_status: 60,
  admin_me: 60,
  admin_dashboard: 60,
  dictionary_list: 60,
  dictionary_detail: 60,
  collection_list: 60,
  collection_detail: 60,
  admin_term_list: 60,
  admin_term_detail: 60,
  admin_term_create: 20,
  admin_term_patch: 20,
  admin_term_publish: 20,
  admin_term_disable: 20,
  admin_term_enable: 20,
  admin_term_delete: 20,
  admin_unit_list: 60,
  admin_unit_detail: 60,
  admin_unit_create: 20,
  admin_unit_reorder: 20,
  admin_unit_patch: 20,
  admin_unit_delete: 20,
  admin_unit_publish: 20,
  admin_unit_disable: 20,
  admin_unit_enable: 20,
  admin_media_upload: 20,
  admin_media_delete: 20,
  admin_level_list: 60,
  admin_level_detail: 60,
  admin_level_create: 20,
  admin_level_reorder: 20,
  admin_level_patch: 20,
  admin_level_delete: 20,
  admin_level_publish: 20,
  admin_level_disable: 20,
  admin_level_enable: 20,
  admin_activity_list: 60,
  admin_activity_detail: 60,
  admin_activity_create: 20,
  admin_activity_reorder: 20,
  admin_activity_patch: 20,
  admin_activity_delete: 20,
  admin_card_unit_detail: 60,
  admin_card_save: 20,
  admin_card_detail: 60,
  admin_card_publish: 20,
  admin_card_disable: 20,
  admin_card_enable: 20,
  admin_evolution_disable: 20,
  admin_evolution_enable: 20,
  admin_board_generate: 20,
  admin_board_approve: 20,
  admin_player_list: 60,
  admin_player_detail: 60,
  admin_player_gem_movements: 60,
  admin_player_personal_access: 20,
  admin_player_legal_acceptance_access: 20,
  admin_player_gem_adjust: 20,
  admin_player_xp_adjust: 20,
  admin_player_life_adjust: 20,
  admin_player_progress_correct: 20,
  admin_privacy_list: 60,
  admin_privacy_detail: 60,
  admin_privacy_identity: 20,
  admin_privacy_message: 20,
  admin_privacy_extension: 20,
  admin_privacy_resolve: 20,
  admin_privacy_execute: 20,
  admin_privacy_execution: 60,
  admin_privacy_export: 10,
  admin_legal_publish: 10,
  admin_sanction_list: 60,
  admin_sanction_detail: 60,
  admin_case_list: 60,
  admin_case_detail: 60,
  admin_sanction_create: 20,
  admin_sanction_revoke: 20,
  admin_case_resolve: 20,
};

/**
 * The default storage is process-local and requires exactly one backend
 * instance. Supply a shared implementation before scaling horizontally.
 */
@Injectable()
export class RegistrationRateLimiterService
  implements RegistrationRateLimiter, OnApplicationShutdown
{
  private readonly storage = new ThrottlerStorageService();
  private readonly key = randomBytes(32);

  async check(ip: string, operation: Operation) {
    const ipHash = createHmac('sha256', this.key).update(ip).digest('hex');
    const clientKey = `registration:${operation}:${ipHash}`;
    if (
      !this.storage.storage.has(clientKey) &&
      this.storage.storage.size >= MAX_ACTIVE_KEYS
    ) {
      return { allowed: false, retryAfterSeconds: 60 } as const;
    }
    const record = await this.storage.increment(
      clientKey,
      WINDOW_MS,
      LIMITS[operation],
      0,
      'registration-ip',
    );
    if (record.isBlocked) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, record.timeToBlockExpire),
      } as const;
    }

    const global = await this.storage.increment(
      'registration:global',
      WINDOW_MS,
      GLOBAL_LIMIT,
      0,
      'registration-global',
    );
    return global.isBlocked
      ? ({
          allowed: false,
          retryAfterSeconds: Math.max(1, global.timeToBlockExpire),
        } as const)
      : ({ allowed: true } as const);
  }

  onApplicationShutdown(): void {
    this.storage.onApplicationShutdown();
    this.key.fill(0);
  }
}
