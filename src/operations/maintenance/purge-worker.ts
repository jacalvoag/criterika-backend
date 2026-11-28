import { Pool } from 'pg';
import type { DatabaseSettings } from '../../config/environment.js';
import { postgresPoolOptions } from '../../database/postgres.pool.js';

export class MaintenanceRoleRequiredError extends Error {
  constructor() {
    super('MAINTENANCE_ROLE_REQUIRED');
    this.name = 'MaintenanceRoleRequiredError';
  }
}

export function createMaintenancePool(settings: DatabaseSettings): Pool {
  const pool = new Pool({
    ...postgresPoolOptions(settings),
    application_name: 'criterika-maintenance',
  });
  // A pg error can carry SQL text or connection data: report only a code.
  pool.on('error', () => console.error('MAINTENANCE_CONNECTION_ERROR'));
  return pool;
}

/**
 * Fails fast when the login is not a member of `criterika_maintenance`, so the
 * purge never runs with the API credential by mistake.
 */
export async function assertMaintenanceRole(
  pool: Pick<Pool, 'query'>,
): Promise<void> {
  const { rows } = await pool.query<{ ok: boolean }>(
    "SELECT pg_has_role(current_user,'criterika_maintenance','USAGE') AS ok",
  );
  if (rows[0]?.ok !== true) throw new MaintenanceRoleRequiredError();
}

/** Safe to print: configuration errors name variables, never values. */
export function purgeErrorCode(error: unknown): string {
  if (error instanceof MaintenanceRoleRequiredError)
    return 'MAINTENANCE_ROLE_REQUIRED';
  const message = error instanceof Error ? error.message : '';
  if (/^Configuración inválida: [A-Z0-9_, ]+\.$/.test(message)) return message;
  return 'PURGE_START_FAILED';
}
