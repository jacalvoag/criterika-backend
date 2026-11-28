import { parseArgs } from 'node:util';
import {
  loadLegalPackage,
  legalPackageReport,
  LegalBootstrapError,
} from './legal-package.js';

/** File-only command: deliberately does not import Nest, mail or application configuration. */
export function legalCheckCli(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { bundle: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.bundle)
    throw new LegalBootstrapError('LEGAL_BUNDLE_ARGUMENT_REQUIRED');
  const report = legalPackageReport(loadLegalPackage(values.bundle));
  console.log(JSON.stringify(report));
  return report;
}
