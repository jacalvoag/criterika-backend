import { S3PrivateDocuments } from '../../infrastructure/storage/s3-private-documents.js';
import type { Pool } from 'pg';
import type { Mailer } from '@nestjs/mail';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { backupRuntime } from '../backups/backup-runtime.js';
import { ControlRetentionWork } from '../backups/control-retention.js';
import { DeletionWork } from '../privacy/deletion-work.js';
import { InactivityWork } from '../inactivity/inactivity-work.js';
import { SmtpInactivityMail } from '../inactivity/inactivity-mail.js';
import { purgePrivateExports } from '../privacy/private-exports.js';
import { privacyStorage } from '../../infrastructure/storage/storage-settings.js';
/** Factory fails closed when operational configuration is absent; no mock provider is installed. */
export async function privacyCycle(
  pool: Pool,
  mailer: Pick<Mailer, 'send'>,
  contactEmail: string,
) {
  const runner = new TransactionRunner(pool),
    runtime = await backupRuntime(runner),
    storage = privacyStorage(process.env);
  if (!storage) throw new Error('PRIVATE_STORAGE_REQUIRED');
  if (!contactEmail.trim()) throw new Error('PRIVACY_CONTACT_EMAIL_REQUIRED');
  await new S3PrivateDocuments(
    runtime.aws,
    process.env.PRIVACY_S3_BUCKET!,
    process.env.PRIVACY_S3_PREFIX ?? 'privacy/',
  ).assertPrivate();
  const deletion = new DeletionWork(runner, storage, runtime.ledger),
    inactivity = new InactivityWork(
      runner,
      new SmtpInactivityMail(mailer, contactEmail),
    );
  return {
    controls: new ControlRetentionWork(runner, runtime.ledger, () =>
      runtime.inspect(false),
    ),
    async run(limit: number, signal?: AbortSignal) {
      await runtime.ledger.heartbeat();
      const inactive = await inactivity.cycle(limit, () => new Date(), signal);
      const deleted = await deletion.cycle(limit, () => new Date(), signal);
      if (!process.env.PRIVACY_EXPORT_DIRECTORY)
        throw new Error('EXPORT_DIRECTORY_REQUIRED');
      const exportsDeleted = await purgePrivateExports(
        process.env.PRIVACY_EXPORT_DIRECTORY,
      );
      return { inactive, deleted, exportsDeleted };
    },
  };
}
