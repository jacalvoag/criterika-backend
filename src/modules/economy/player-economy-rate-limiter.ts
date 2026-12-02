import { createHmac, randomBytes } from 'node:crypto';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';

export type PlayerEconomyRoute =
  | 'economy'
  | 'progress'
  | 'gem_movements'
  | 'life_packages'
  | 'life_purchases'
  | 'life_purchase_receipt'
  | 'evolution_purchases'
  | 'evolution_purchase_receipt'
  | 'attempt_heartbeat'
  | 'level_preview'
  | 'attempt_current'
  | 'attempt_start'
  | 'attempt_abandon'
  | 'attempt_execution'
  | 'attempt_answer'
  | 'attempt_detail'
  | 'attempt_history'
  | 'avatar_replace'
  | 'avatar_delete'
  | 'media_read'
  | 'privacy_help'
  | 'privacy_requests'
  | 'privacy_request_detail'
  | 'privacy_request_create'
  | 'privacy_message_create'
  | 'privacy_intake_start'
  | 'privacy_intake_resend'
  | 'privacy_intake_verify'
  | 'privacy_external_requests'
  | 'privacy_external_request_detail'
  | 'privacy_external_request_create'
  | 'privacy_attachment_create'
  | 'privacy_email_confirmation'
  | 'privacy_export'
  | 'privacy_deletion_create';

export type PlayerEconomyRateLimit =
  { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface PlayerEconomyRateLimiter {
  check(ip: string, route: PlayerEconomyRoute): Promise<PlayerEconomyRateLimit>;
}

export const PLAYER_ECONOMY_RATE_LIMITER = Symbol(
  'PLAYER_ECONOMY_RATE_LIMITER',
);

/**
 * The contract declares 429 for these routes without numbers, so this follows
 * the documented registration criterion (src/modules/auth/README.md): one
 * minute per address, 60 requests like the documents query.
 */
export const PLAYER_ECONOMY_WINDOW_MS = 60_000;
export const PLAYER_ECONOMY_LIMIT_PER_ROUTE = 60;
/** Decision 1 of the PR #81 review: the purchase spends gems, so it is lower. */
export const LIFE_PURCHASE_LIMIT_PER_IP = 20;
/** Uploads read up to 5 MiB and write to storage, so they are lower too. */
export const AVATAR_WRITE_LIMIT_PER_IP = 20;
/** A collection screen requests one image per obtained card and stage. */
export const MEDIA_READ_LIMIT_PER_IP = 240;
export const PRIVACY_WRITE_LIMIT_PER_IP = 20;
export const PRIVACY_EXPORT_LIMIT_PER_IP = 6;

/** Requests per address and route in one window. */
export const PLAYER_ECONOMY_LIMITS: Readonly<
  Record<PlayerEconomyRoute, number>
> = {
  economy: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  progress: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  gem_movements: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  life_packages: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  life_purchases: LIFE_PURCHASE_LIMIT_PER_IP,
  life_purchase_receipt: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  // Spends gems like the life purchase, so it shares its lower limit.
  evolution_purchases: LIFE_PURCHASE_LIMIT_PER_IP,
  evolution_purchase_receipt: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_heartbeat: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  level_preview: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_current: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_start: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_abandon: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_execution: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_answer: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_detail: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  attempt_history: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  avatar_replace: AVATAR_WRITE_LIMIT_PER_IP,
  avatar_delete: AVATAR_WRITE_LIMIT_PER_IP,
  media_read: MEDIA_READ_LIMIT_PER_IP,
  privacy_help: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  privacy_requests: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  privacy_request_detail: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  // Writes open or extend a case reviewed by a person: lower, like the purchases.
  privacy_request_create: PRIVACY_WRITE_LIMIT_PER_IP,
  privacy_message_create: PRIVACY_WRITE_LIMIT_PER_IP,
  // External channel: public or limited credentials, so every write is low.
  privacy_intake_start: PRIVACY_WRITE_LIMIT_PER_IP,
  privacy_intake_resend: PRIVACY_WRITE_LIMIT_PER_IP,
  privacy_intake_verify: PRIVACY_WRITE_LIMIT_PER_IP,
  privacy_external_requests: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  privacy_external_request_detail: PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  privacy_external_request_create: PRIVACY_WRITE_LIMIT_PER_IP,
  privacy_attachment_create: PRIVACY_WRITE_LIMIT_PER_IP,
  privacy_email_confirmation: PRIVACY_WRITE_LIMIT_PER_IP,
  // The report reads the whole account and the private objects: low, like a write.
  privacy_export: PRIVACY_EXPORT_LIMIT_PER_IP,
  privacy_deletion_create: PRIVACY_WRITE_LIMIT_PER_IP,
};
const MAX_ACTIVE_KEYS = 10_000;

/**
 * Same mechanism as RegistrationRateLimiterService: @nestjs/throttler storage,
 * process-local, so it requires exactly one backend instance. Addresses are
 * hashed with a per-process key and never kept in clear.
 */
@Injectable()
export class PlayerEconomyRateLimiterService
  implements PlayerEconomyRateLimiter, OnApplicationShutdown
{
  private readonly storage = new ThrottlerStorageService();
  private readonly key = randomBytes(32);

  async check(
    ip: string,
    route: PlayerEconomyRoute,
  ): Promise<PlayerEconomyRateLimit> {
    const ipHash = createHmac('sha256', this.key).update(ip).digest('hex');
    const clientKey = `player-economy:${route}:${ipHash}`;
    if (
      !this.storage.storage.has(clientKey) &&
      this.storage.storage.size >= MAX_ACTIVE_KEYS
    ) {
      return { allowed: false, retryAfterSeconds: 60 };
    }
    const record = await this.storage.increment(
      clientKey,
      PLAYER_ECONOMY_WINDOW_MS,
      PLAYER_ECONOMY_LIMITS[route],
      0,
      'player-economy-ip',
    );
    return record.isBlocked
      ? {
          allowed: false,
          retryAfterSeconds: Math.max(1, record.timeToBlockExpire),
        }
      : { allowed: true };
  }

  onApplicationShutdown(): void {
    this.storage.onApplicationShutdown();
    this.key.fill(0);
  }
}
