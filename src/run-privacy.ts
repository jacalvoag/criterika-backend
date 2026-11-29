import 'reflect-metadata';
import { privacyCli } from './operations/privacy/privacy-cli.js';
import { PrivacyOperationError } from './operations/privacy/admin-authorization.js';
privacyCli(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error: unknown) => {
    console.error(
      JSON.stringify({
        status: 'error',
        code:
          error instanceof PrivacyOperationError
            ? error.code
            : 'PRIVACY_OPERATION_FAILED',
      }),
    );
    process.exitCode = 1;
  });
