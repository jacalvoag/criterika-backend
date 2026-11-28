import { readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { validateEnvironment } from '../../config/environment.js';
import { postgresPoolOptions } from '../../database/postgres.pool.js';
import { AdminProvisionError, parseAdminRoster } from './admin-roster.js';

/** File errors reveal only their stage, never filenames, content or native diagnostics. */
export function readAdminRoster(path: string) {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new AdminProvisionError('ADMIN_ROSTER_UNREADABLE');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new AdminProvisionError('ADMIN_ROSTER_JSON_INVALID');
  }
  return parseAdminRoster(parsed);
}

export function readAdminDatabaseSettings() {
  try {
    loadEnvFile('.env');
  } catch {
    throw new AdminProvisionError('ADMIN_ENV_UNREADABLE');
  }
  let settings: ReturnType<typeof validateEnvironment>;
  try {
    settings = validateEnvironment(process.env);
  } catch {
    throw new AdminProvisionError('ADMIN_ENV_INVALID');
  }
  try {
    // Check the CA before requesting any passwords or creating a connection.
    return { settings, options: postgresPoolOptions(settings.database) };
  } catch {
    throw new AdminProvisionError('ADMIN_CA_FILE_UNREADABLE');
  }
}
