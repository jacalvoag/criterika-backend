import 'reflect-metadata';
import { backupsCli } from './operations/backups/backups-cli.js';
import { PrivacyOperationError } from './operations/privacy/admin-authorization.js';
backupsCli(process.argv.slice(2))
  .then((result) => {
    console.log(JSON.stringify(result));
    const outcome = result as { failures?: unknown; pending?: unknown };
    if (Array.isArray(outcome.failures) && outcome.failures.length)
      process.exitCode = 1;
    else if (typeof outcome.pending === 'number' && outcome.pending > 0)
      process.exitCode = 2;
  })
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
