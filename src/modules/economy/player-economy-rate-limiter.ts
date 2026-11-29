import { createHmac, randomBytes } from 'node:crypto';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';

export type PlayerEconomyRoute =
  | 'economy'
  | 'progress'
  | 'gem_movements'
  | 'life_packages'
  | 'life_purchases'
  | 'life_purchase_receipt';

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
      PLAYER_ECONOMY_LIMIT_PER_ROUTE,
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
