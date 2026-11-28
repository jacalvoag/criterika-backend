import 'reflect-metadata';
import {
  legalBootstrapCli,
  legalBootstrapError,
} from './operations/legal/legal-bootstrap-cli.js';
try {
  await legalBootstrapCli(process.argv.slice(2));
} catch (error) {
  console.error(
    JSON.stringify({ status: 'error', code: legalBootstrapError(error) }),
  );
  process.exitCode = 1;
}
