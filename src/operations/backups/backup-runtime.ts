import { LocalCopies } from './local-copies.js';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import { AwsCli } from '../../infrastructure/storage/aws-cli.js';
import { S3PrivateDocuments } from '../../infrastructure/storage/s3-private-documents.js';
import { SignedDeletionLedger } from './deletion-ledger.js';
import { BackupInventory } from './backup-inventory.js';
import { PrivacyOperationError } from '../privacy/admin-authorization.js';
export async function backupRuntime(
  runner: TransactionRunner,
  env = process.env,
) {
  const region = env.AWS_REGION ?? '',
    bucket = env.PRIVACY_LEDGER_BUCKET ?? '';
  if (
    !bucket ||
    bucket === env.PRIVACY_S3_BUCKET ||
    bucket === env.DEPLOY_BUCKET
  )
    throw new PrivacyOperationError('SEPARATE_LEDGER_BUCKET_REQUIRED');
  const value = env.PRIVACY_LEDGER_HMAC_KEY_BASE64 ?? '',
    key = Buffer.from(value, 'base64');
  if (
    key.length !== 32 ||
    key.toString('base64') !== value ||
    [
      'IDEMPOTENCY_HMAC_KEY_BASE64',
      'REGISTRATION_CODE_HMAC_KEY_BASE64',
      'REGISTRATION_MAIL_KEY_BASE64',
    ].some((name) => env[name] === value)
  )
    throw new PrivacyOperationError('INDEPENDENT_LEDGER_KEY_REQUIRED');
  const aws = new AwsCli(
      region,
      env.PRIVACY_S3_TEST_ENDPOINT,
      env.AWS_CLI_BIN ?? 'aws',
    ),
    documents = new S3PrivateDocuments(aws, bucket, 'ledger/');
  await documents.assertPrivate();
  const versions = await aws.call('s3api', 'get-bucket-versioning', [
    '--bucket',
    bucket,
  ]);
  if (versions.Status !== undefined)
    throw new PrivacyOperationError('UNVERSIONED_LEDGER_BUCKET_REQUIRED');
  const installation = await runner.read(
    async (tx) =>
      (
        await tx.query<{ instalacion_id: string }>(
          'SELECT instalacion_id FROM control_sql.puerta_restauracion WHERE singleton',
        )
      ).rows[0]?.instalacion_id,
  );
  if (!installation) throw new PrivacyOperationError('RESTORE_GATE_MISSING');
  if (env.PRIVACY_INSTALLATION_ID !== installation)
    throw new PrivacyOperationError('PRIVACY_INSTALLATION_ID_MISMATCH');
  const ledger = new SignedDeletionLedger(documents, key, installation);
  const inventory = new BackupInventory(
    aws,
    env.PRIVACY_RDS_INSTANCE_ID ?? '',
    env.AWS_ACCOUNT_ID ?? '',
    env.PRIVACY_BACKUP_EXPORT_BUCKET ?? '',
    env.PRIVACY_BACKUP_EXPORT_PREFIX ?? 'backups/',
  );
  const name =
    env.PRIVACY_RUNNING_DB_INSTANCE_ID ?? env.PRIVACY_RDS_INSTANCE_ID ?? '';
  const response = await aws.call('rds', 'describe-db-instances', [
    '--db-instance-identifier',
    name,
  ]);
  const live = (
    response.DBInstances as
      { DbiResourceId: string; Endpoint: { Address: string } }[] | undefined
  )?.[0];
  if (!live?.DbiResourceId || live.Endpoint?.Address !== env.DB_HOST)
    throw new PrivacyOperationError('DATABASE_INSTANCE_BINDING_FAILED');
  const localCopies = new LocalCopies(env.PRIVACY_BACKUP_DIRECTORY ?? '', key);
  const inspect = async (apply = false) => {
    const r = await inventory.inspect(apply),
      local = await localCopies.inspect(apply, r.checkedAt);
    return {
      ...r,
      pending: r.pending + local.pending,
      deleted: r.deleted + local.deleted,
      oldestCopy: !r.oldestCopy
        ? local.oldestCopy
        : !local.oldestCopy
          ? r.oldestCopy
          : new Date(Math.min(+r.oldestCopy, +local.oldestCopy)),
    };
  };
  return {
    inspect,
    localCopies,
    aws,
    ledger,
    inventory,
    documents,
    resourceId: live.DbiResourceId,
    runningInstance: name,
  };
}
