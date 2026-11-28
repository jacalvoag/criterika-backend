import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { normalizeRegistrationEmail } from '../../modules/auth/registration-email.js';
import { AdminProvisionError } from './admin-roster.js';
import { readAdminRoster, readAdminDatabaseSettings } from './admin-files.js';

/** Shared local operator arguments; no password can be provided in argv. */
export function adminCommand(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      roster: { type: 'string' },
      email: { type: 'string' },
      operator: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (!values.roster || !values.email || !values.operator?.trim())
    throw new AdminProvisionError('ADMIN_ARGUMENTS_REQUIRED');
  const roster = readAdminRoster(values.roster);
  const email = normalizeRegistrationEmail(values.email);
  const target = roster.find((person) => person.correo === email);
  if (!target) throw new AdminProvisionError('ADMIN_NOT_IN_ROSTER');
  const { settings, options } = readAdminDatabaseSettings();
  if (values.operator === settings.database.user)
    throw new AdminProvisionError('SEPARATE_OPERATOR_REQUIRED');
  return { roster, email, target, operator: values.operator, options };
}

export function adminOperatorPool(
  command: ReturnType<typeof adminCommand>,
  password: string,
) {
  if (!password) throw new AdminProvisionError('OPERATOR_PASSWORD_REQUIRED');
  const pool = new Pool({
    ...command.options,
    user: command.operator,
    password,
    options: '-c timezone=UTC -c role=criterika_owner',
    application_name: 'criterika-admin-bootstrap',
    max: 1,
  });
  pool.on('error', () => console.error('OPERATOR_CONNECTION_ERROR'));
  return pool;
}
