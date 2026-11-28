import { readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { validateEnvironment } from '../../config/environment.js';
import { postgresPoolOptions } from '../../database/postgres.pool.js';
import { TransactionCommitUncertainError } from '../../database/transaction-runner.js';
import { normalizeRegistrationEmail } from '../../modules/auth/registration-email.js';
import { isRegistrationPasswordLengthValid } from '../../modules/auth/registration-password.js';
import { hiddenInput } from '../hidden-input.js';
import { AdminProvisionError, parseAdminRoster } from './admin-roster.js';
import { AdminProvisioner } from './provision-admin.js';

/** No SMTP, no email confirmation and no HTTP module is activated by this command. */
export async function provisionAdminCli(args: string[]) {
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
  const roster = parseAdminRoster(
    JSON.parse(readFileSync(values.roster, 'utf8')),
  );
  const email = normalizeRegistrationEmail(values.email);
  const target = roster.find((item) => item.correo === email);
  if (!target) throw new AdminProvisionError('ADMIN_NOT_IN_ROSTER');
  // loadEnvFile preserves externally supplied settings; never rewrite the API's .env.
  loadEnvFile('.env');
  const settings = validateEnvironment(process.env);
  if (values.operator === settings.database.user)
    throw new AdminProvisionError('SEPARATE_OPERATOR_REQUIRED');
  console.log(
    `Crear cuenta administrativa sin confirmar para ${target.nombre}: ${email}`,
  );
  console.log(
    'Las entradas privadas no se muestran. Ctrl+C cancela sin crear la cuenta.',
  );
  let operatorPassword = await hiddenInput(
    'Contraseña del operador PostgreSQL: ',
  );
  let password = await hiddenInput(
    'Nueva contraseña de la cuenta (12–128 caracteres): ',
  );
  let repeated = await hiddenInput('Repite la nueva contraseña: ');
  if (password !== repeated)
    throw new AdminProvisionError('ADMIN_PASSWORD_MISMATCH');
  if (!isRegistrationPasswordLengthValid(password))
    throw new AdminProvisionError('ADMIN_PASSWORD_INVALID');
  if (!operatorPassword)
    throw new AdminProvisionError('OPERATOR_PASSWORD_REQUIRED');
  const pool = new Pool({
    ...postgresPoolOptions({
      ...settings.database,
      user: values.operator,
      password: operatorPassword,
    }),
    // Membership is enforced by PostgreSQL. The API login must never be granted this role.
    options: '-c timezone=UTC -c role=criterika_owner',
    application_name: 'criterika-admin-provision',
    max: 1,
  });
  pool.on('error', () => console.error('OPERATOR_CONNECTION_ERROR'));
  try {
    const result = await new AdminProvisioner(pool).create(
      { administradores: roster },
      email,
      password,
    );
    console.log(JSON.stringify(result));
  } finally {
    // Drop references; JavaScript cannot guarantee erasure of immutable strings.
    operatorPassword = password = repeated = '';
    await pool.end();
  }
}

export function provisionErrorCode(error: unknown): string {
  if (error instanceof AdminProvisionError) return error.code;
  if (error instanceof TransactionCommitUncertainError)
    return 'COMMIT_UNCERTAIN';
  const message = error instanceof Error ? error.message : '';
  if (
    ['TERMINAL_REQUIRED', 'INPUT_CANCELLED', 'INPUT_TOO_LONG'].includes(message)
  )
    return message;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code)
    ? `POSTGRES_${code}`
    : 'ADMIN_PROVISION_CONFIGURATION_OR_CONNECTION_ERROR';
}
