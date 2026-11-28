import { legalCheckCli } from './operations/legal/legal-check-cli.js';
import { LegalBootstrapError } from './operations/legal/legal-package.js';
try {
  if (legalCheckCli(process.argv.slice(2)).status !== 'ready')
    process.exitCode = 1;
} catch (error) {
  console.error(
    JSON.stringify({
      status: 'error',
      code:
        error instanceof LegalBootstrapError
          ? error.code
          : 'LEGAL_PACKAGE_CHECK_FAILED',
    }),
  );
  process.exitCode = 1;
}
