import 'reflect-metadata';
import {
  provisionAdminCli,
  provisionErrorCode,
} from './operations/admin/provision-admin-cli.js';

try {
  await provisionAdminCli(process.argv.slice(2));
} catch (error) {
  console.error(
    JSON.stringify({ status: 'error', code: provisionErrorCode(error) }),
  );
  process.exitCode = 1;
}
