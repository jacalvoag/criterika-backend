import 'reflect-metadata';
import { backupsCli } from './operations/backups/backups-cli.js';
import { PrivacyOperationError } from './operations/privacy/admin-authorization.js';
backupsCli(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error: unknown) => {
    console.error(
      JSON.stringify({
        status: 'error',
        code:
          error instanceof PrivacyOperationError
            ? error.code
            : 'BACKUP_OPERATION_FAILED',
      }),
    );
    process.exitCode = 1;
  });
