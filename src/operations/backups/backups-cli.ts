import { TransactionRunner } from '../../database/transaction-runner.js';
import { purgeSettings } from '../maintenance/purge-settings.js';
import {
  assertMaintenanceRole,
  createMaintenancePool,
} from '../maintenance/purge-worker.js';
import { withMaintenanceLease } from '../maintenance/maintenance-lease.js';
import { privacyStorage } from '../../infrastructure/storage/storage-settings.js';
import { backupRuntime } from './backup-runtime.js';
import { RestorePrivacy, assertPrivacyReady } from './restore-privacy.js';
import { PrivacyOperationError } from '../privacy/admin-authorization.js';
import { maintenanceContext } from '../privacy/deletion-work.js';
/** Scope/target identifiers are public configuration; no password or signing key goes on argv. */
export async function backupsCli(args: string[]) {
  const [command, ...rest] = args,
    apply = rest.includes('--apply');
  const pool = createMaintenancePool(purgeSettings(process.env).database);
  try {
    await assertMaintenanceRole(pool);
    const runner = new TransactionRunner(pool),
      runtime = await backupRuntime(runner);
    if (command === 'inventory') return runtime.inspect(apply);
    if (command === 'register-local-copy') {
      const source = rest[rest.indexOf('--file') + 1],
        date = rest[rest.indexOf('--created-at') + 1];
      if (
        !rest.includes('--file') ||
        !rest.includes('--created-at') ||
        !source ||
        !date
      )
        throw new PrivacyOperationError('BACKUP_COPY_INPUT_REQUIRED');
      if (!apply) return { status: 'DRY_RUN', action: 'REGISTER_LOCAL_COPY' };
      return runtime.localCopies.register(source, new Date(date));
    }
    if (command === 'initialize-ledger') {
      if (
        runtime.runningInstance !== process.env.PRIVACY_RDS_INSTANCE_ID ||
        runtime.resourceId !== process.env.PRIVACY_ORIGIN_DB_RESOURCE_ID
      )
        throw new PrivacyOperationError('LEDGER_INITIALIZATION_NOT_ORIGIN');

      if (!apply)
        return { status: 'DRY_RUN', action: 'INITIALIZE_EMPTY_LEDGER' };
      await runner.run(maintenanceContext(), async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0))",
        );
        if (
          (
            await tx.query(
              'SELECT 1 FROM criterika.controles_eliminacion LIMIT 1',
            )
          ).rowCount ||
          (
            await tx.query(
              'SELECT 1 FROM control_sql.trabajos_eliminacion LIMIT 1',
            )
          ).rowCount
        )
          throw new PrivacyOperationError('LEDGER_INITIALIZATION_UNSAFE');
      });
      // Conditional create never replaces an existing ledger.
      await runtime.ledger.initialize();
      return { status: 'LEDGER_INITIALIZED' };
    }
    if (command === 'heartbeat') {
      await runtime.ledger.heartbeat();
      return { status: 'LEDGER_HEARTBEAT_CONFIRMED' };
    }
    if (command === 'verify-live') {
      if (runtime.runningInstance !== process.env.PRIVACY_RDS_INSTANCE_ID)
        throw new PrivacyOperationError('RESTORE_RUN_REQUIRED');
      const document = await runtime.ledger.read(true);
      await runner.run(maintenanceContext(), async (tx) => {
        const local = (
          await tx.query<{ id: string; sujeto_tecnico_id: string }>(
            'SELECT id,sujeto_tecnico_id FROM criterika.controles_eliminacion',
          )
        ).rows;
        if (
          local.some(
            (row) =>
              !document.document.records.some(
                (r) => r.id === row.id && r.accountId === row.sujeto_tecnico_id,
              ),
          )
        )
          throw new PrivacyOperationError('LEDGER_INCOMPLETE');
        for (const row of document.document.records)
          if (
            (
              await tx.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
                row.accountId,
              ])
            ).rowCount
          )
            throw new PrivacyOperationError('RESTORE_EXCLUSION_INCOMPLETE');
        await tx.query(
          "UPDATE control_sql.puerta_restauracion SET estado='ABIERTA',registro_revision=$1,registro_sha256=$2,verificada_en=$3,destino_recurso_id=$4",
          [
            document.document.revision,
            document.sha256,
            new Date(),
            runtime.resourceId,
          ],
        );
      });
      await assertPrivacyReady(runner, runtime.ledger, runtime.resourceId);
      return { status: 'LIVE_PRIVACY_GATE_VERIFIED' };
    }
    if (command === 'restore') {
      const snapshot = rest[rest.indexOf('--snapshot') + 1],
        target = rest[rest.indexOf('--target') + 1];
      if (
        !rest.includes('--snapshot') ||
        !rest.includes('--target') ||
        !snapshot ||
        !target ||
        !/^criterika-restore-[a-z0-9-]+$/.test(target) ||
        target === process.env.PRIVACY_RDS_INSTANCE_ID
      )
        throw new PrivacyOperationError('ISOLATED_RESTORE_TARGET_REQUIRED');
      const source = await runtime.aws.call('rds', 'describe-db-snapshots', [
        '--db-snapshot-identifier',
        snapshot,
      ]);
      const s = (
        source.DBSnapshots as
          | {
              DBInstanceIdentifier: string;
              SnapshotCreateTime: string;
              OriginalSnapshotCreateTime?: string;
              DBSnapshotArn: string;
            }[]
          | undefined
      )?.[0];
      if (
        !s ||
        s.DBInstanceIdentifier !== process.env.PRIVACY_RDS_INSTANCE_ID ||
        !s.DBSnapshotArn.includes(
          ':' + process.env.AWS_ACCOUNT_ID + ':snapshot:',
        )
      )
        throw new PrivacyOperationError('RESTORE_SOURCE_INVALID');
      if (!apply)
        return {
          status: 'DRY_RUN',
          target,
          sourceSnapshot: s.DBSnapshotArn,
          ordinaryAccess: 'CLOSED',
        };
      const db = await runtime.aws.call('rds', 'describe-db-instances', [
        '--db-instance-identifier',
        target,
      ]);
      const targetDb = (
        db.DBInstances as
          | { Endpoint?: { Address: string }; PubliclyAccessible?: boolean }[]
          | undefined
      )?.[0];
      if (
        targetDb?.Endpoint?.Address !== process.env.DB_HOST ||
        targetDb?.PubliclyAccessible !== false
      )
        throw new PrivacyOperationError('RESTORE_TARGET_NOT_ISOLATED');
      const storage = privacyStorage(process.env);
      if (!storage) throw new PrivacyOperationError('PRIVATE_STORAGE_REQUIRED');
      // Keep the pool alive until the lease and its SQL work have completed.
      return await withMaintenanceLease(pool, () =>
        new RestorePrivacy(
          runner,
          runtime.ledger,
          storage,
          runtime.resourceId,
        ).apply(new Date(s.OriginalSnapshotCreateTime ?? s.SnapshotCreateTime)),
      );
    }
    throw new PrivacyOperationError('UNKNOWN_BACKUP_ACTION');
  } finally {
    await pool.end();
  }
}
