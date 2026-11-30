import { AwsCli } from '../../infrastructure/storage/aws-cli.js';
import { S3PrivateDocuments } from '../../infrastructure/storage/s3-private-documents.js';
import { PrivacyOperationError } from '../../operations/privacy/admin-authorization.js';
import type { PrivateObjectReader } from '../../operations/privacy/personal-export.js';

/**
 * Reader of the private binaries a holder's report includes. Without the
 * storage configured the report can still be built when the holder has no
 * binaries; the first read of one fails with a stable code instead.
 */
export function privateDocumentReader(
  env: NodeJS.ProcessEnv,
): PrivateObjectReader {
  const bucket = env['PRIVACY_S3_BUCKET'];
  const region = env['AWS_REGION'];
  if (!bucket || !region)
    return {
      read: () =>
        Promise.reject(new PrivacyOperationError('STORAGE_UNAVAILABLE')),
    };
  return new S3PrivateDocuments(
    new AwsCli(
      region,
      env['PRIVACY_S3_TEST_ENDPOINT'],
      env['AWS_CLI_BIN'] ?? 'aws',
    ),
    bucket,
    env['PRIVACY_S3_PREFIX'] ?? 'privacy/',
  );
}
