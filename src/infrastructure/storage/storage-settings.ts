import { AwsCli } from './aws-cli.js';
import { S3ObjectStorage } from './s3-object-storage.js';
export function privacyStorage(env: NodeJS.ProcessEnv) {
  const bucket = env.PRIVACY_S3_BUCKET;
  if (!bucket) return undefined;
  const region = env.AWS_REGION;
  if (!region) throw new Error('Configuración inválida: AWS_REGION.');
  return new S3ObjectStorage(
    new AwsCli(region, env.PRIVACY_S3_TEST_ENDPOINT, env.AWS_CLI_BIN ?? 'aws'),
    bucket,
    env.PRIVACY_S3_PREFIX ?? 'privacy/',
  );
}
