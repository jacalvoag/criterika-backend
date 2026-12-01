import type { MediaObjects } from '../../modules/media/media-objects.port.js';
import { AwsCli } from './aws-cli.js';
import { S3ObjectStorage } from './s3-object-storage.js';
import { S3PrivateDocuments } from './s3-private-documents.js';

function privacyScope(env: NodeJS.ProcessEnv) {
  const bucket = env.PRIVACY_S3_BUCKET;
  if (!bucket) return undefined;
  const region = env.AWS_REGION;
  if (!region) throw new Error('Configuración inválida: AWS_REGION.');
  return {
    aws: new AwsCli(
      region,
      env.PRIVACY_S3_TEST_ENDPOINT,
      env.AWS_CLI_BIN ?? 'aws',
    ),
    bucket,
    prefix: env.PRIVACY_S3_PREFIX ?? 'privacy/',
  };
}

export function privacyStorage(env: NodeJS.ProcessEnv) {
  const scope = privacyScope(env);
  return scope && new S3ObjectStorage(scope.aws, scope.bucket, scope.prefix);
}

/**
 * Media binaries live in the same private bucket and prefix that the personal
 * export reads and the purge worker deletes from; there is no second bucket.
 * Null while the bucket is not configured: the routes answer 503.
 */
export function privacyMediaObjects(
  env: NodeJS.ProcessEnv,
): MediaObjects | null {
  const scope = privacyScope(env);
  if (!scope) return null;
  const documents = new S3PrivateDocuments(
    scope.aws,
    scope.bucket,
    scope.prefix,
  );
  // Same create-only PUT as the content media, with its abort signal: the
  // avatar write runs while its reservation is locked and must be bounded.
  const objects = new S3ObjectStorage(scope.aws, scope.bucket, scope.prefix);
  return {
    prefix: scope.prefix,
    put: (key, body, contentType, signal) =>
      objects.put(key, body, contentType, signal),
    read: (key) => documents.read(key),
  };
}
