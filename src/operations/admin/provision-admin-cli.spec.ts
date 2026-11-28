import {
  provisionAdminCli,
  provisionErrorCode,
} from './provision-admin-cli.js';
import { AdminProvisionError } from './admin-roster.js';
import { TransactionCommitUncertainError } from '../../database/transaction-runner.js';

it('solo expone códigos controlados incluso si el error incluye credenciales', () => {
  expect(provisionErrorCode(new Error('smtp://usuario:secreto@host'))).toBe(
    'ADMIN_PROVISION_CONFIGURATION_OR_CONNECTION_ERROR',
  );
  expect(
    provisionErrorCode({ code: '42501', detail: 'secreto ficticio' }),
  ).toBe('POSTGRES_42501');
  expect(provisionErrorCode({ code: 'secreto ficticio' })).not.toContain(
    'secreto',
  );
  expect(
    provisionErrorCode(new AdminProvisionError('ADMIN_ROSTER_INVALID')),
  ).toBe('ADMIN_ROSTER_INVALID');
  expect(provisionErrorCode(new TransactionCommitUncertainError())).toBe(
    'COMMIT_UNCERTAIN',
  );
});

it('rechaza argumentos ausentes o una bandera de contraseña antes de pedir secretos', async () => {
  await expect(provisionAdminCli([])).rejects.toThrow(
    'ADMIN_ARGUMENTS_REQUIRED',
  );
  await expect(
    provisionAdminCli(['--password', 'no_admitido']),
  ).rejects.toThrow();
});
