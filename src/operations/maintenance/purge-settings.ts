import {
  MAX_MARK_RETENTION_MS,
  MIN_MARK_RETENTION_MS,
} from '../../modules/system/repositories/idempotency-retention.repository.js';
import {
  validateEnvironment,
  type DatabaseSettings,
} from '../../config/environment.js';
import type { PurgePolicy } from '../../modules/system/temporary-data-purge.service.js';

export interface PurgeSettings {
  database: DatabaseSettings;
  limit: number;
  intervalMs: number;
  policy: PurgePolicy;
}

const MAINTENANCE_NAMES: Record<string, string> = {
  DB_USER: 'MAINTENANCE_DB_USER',
  DB_PASSWORD: 'MAINTENANCE_DB_PASSWORD',
};

/**
 * Settings of the separate maintenance process. Connection target, TLS and CA
 * come from the usual `DB_*` variables; only the login is its own, and it must
 * not be the API login. Errors name variables, never values.
 */
export function purgeSettings(env: Record<string, unknown>): PurgeSettings {
  const invalid = new Set<string>();
  let database: DatabaseSettings | undefined;
  try {
    database = validateEnvironment({
      ...env,
      DB_USER: env['MAINTENANCE_DB_USER'],
      DB_PASSWORD: env['MAINTENANCE_DB_PASSWORD'],
      DB_POOL_MAX: '2',
    }).database;
  } catch (error) {
    const names = /: (.+)\.$/.exec((error as Error).message)?.[1] ?? '';
    for (const name of names.split(', ').filter(Boolean))
      invalid.add(MAINTENANCE_NAMES[name] ?? name);
  }
  const apiUser = env['DB_USER'];
  if (
    database &&
    typeof apiUser === 'string' &&
    apiUser.trim() === database.user
  )
    invalid.add('MAINTENANCE_DB_USER');
  const number = (name: string, fallback: number, min: number, max: number) => {
    const value = env[name] ?? String(fallback);
    if (
      typeof value !== 'string' ||
      !/^\d+$/.test(value) ||
      Number(value) < min ||
      Number(value) > max
    ) {
      invalid.add(name);
      return fallback;
    }
    return Number(value);
  };
  const minute = 60_000;
  const day = 24 * 60 * minute;
  const settings = {
    limit: number('PURGE_BATCH', 100, 1, 500),
    intervalMs: number('PURGE_INTERVAL_MS', 60_000, 5_000, 3_600_000),
    policy: {
      registrationGraceMs: number(
        'PURGE_REGISTRATION_GRACE_MS',
        10 * minute,
        minute,
        12 * 60 * minute,
      ),
      challengeGraceMs: number(
        'PURGE_CHALLENGE_GRACE_MS',
        60 * minute,
        minute,
        12 * 60 * minute,
      ),
      sessionRetentionMs: number(
        'PURGE_SESSION_RETENTION_MS',
        30 * day,
        day,
        365 * day,
      ),
      idempotencyMarkRetentionMs: number(
        'PURGE_IDEMPOTENCY_MARK_RETENTION_MS',
        30 * day,
        MIN_MARK_RETENTION_MS,
        MAX_MARK_RETENTION_MS,
      ),
    },
  };
  if (invalid.size || !database)
    throw new Error(
      `Configuración inválida: ${[...invalid].sort().join(', ')}.`,
    );
  return { database, ...settings };
}
