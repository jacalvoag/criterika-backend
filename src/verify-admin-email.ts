import 'reflect-metadata';
import { verifyAdminEmailCli } from './operations/admin/verify-admin-email-cli.js';
import { provisionErrorCode } from './operations/admin/provision-admin-cli.js';

try {
  await verifyAdminEmailCli(process.argv.slice(2));
} catch (error) {
  console.error(
    JSON.stringify({ status: 'error', code: provisionErrorCode(error) }),
  );
  process.exitCode = 1;
}
