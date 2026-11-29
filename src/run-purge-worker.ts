import { withMaintenanceLease } from './operations/maintenance/maintenance-lease.js';
import { IntegralRetentionService } from './modules/system/integral-retention.service.js';
import { PostgresIntegralRetentionRepository } from './modules/system/repositories/integral-retention.repository.js';
import { PostgresFileDeletionRepository } from './modules/system/repositories/file-deletion.repository.js';
import { FileDeletionService } from './modules/system/file-deletion.service.js';
import { privacyStorage } from './infrastructure/storage/storage-settings.js';
import 'reflect-metadata';
import { TransactionRunner } from './database/transaction-runner.js';
import { PostgresTaskStatusRepository } from './modules/system/repositories/task-status.repository.js';
import { PostgresIdempotencyRetentionRepository } from './modules/system/repositories/idempotency-retention.repository.js';
import { PostgresSessionRetentionRepository } from './modules/system/repositories/session-retention.repository.js';
import { PostgresTemporaryDataPurgeRepository } from './modules/system/repositories/temporary-data-purge.repository.js';
import { TemporaryDataPurgeService } from './modules/system/temporary-data-purge.service.js';
import { purgeSettings } from './operations/maintenance/purge-settings.js';
import {
  assertMaintenanceRole,
  createMaintenancePool,
  purgeErrorCode,
} from './operations/maintenance/purge-worker.js';
import { runRegistrationLoop } from './operations/registration-loop.js';

/** `--once` runs a single cycle and exits non-zero on failure, for a scheduler. */
async function main() {
  const once = process.argv.slice(2).includes('--once');
  const { database, limit, intervalMs, policy } = purgeSettings(process.env);
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const pool = createMaintenancePool(database);
  try {
    await assertMaintenanceRole(pool);
    const core = new TemporaryDataPurgeService(
      new TransactionRunner(pool),
      new PostgresTemporaryDataPurgeRepository(),
      new PostgresSessionRetentionRepository(),
      new PostgresIdempotencyRetentionRepository(),
      new PostgresTaskStatusRepository(),
      policy,
    );
    const runner = new TransactionRunner(pool);
    const storage = privacyStorage(process.env);
    const service = new IntegralRetentionService(
      runner,
      core,
      new PostgresIntegralRetentionRepository(),
      new PostgresTaskStatusRepository(),
      storage
        ? new FileDeletionService(
            runner,
            new PostgresFileDeletionRepository(),
            storage,
          )
        : undefined,
    );
    if (once) {
      const result = await withMaintenanceLease(pool, () =>
        service.cycle(limit),
      );
      console.log(JSON.stringify(result));
      if (result.failures.length) process.exitCode = 1;
      else if (result.partial) process.exitCode = 2;
      return;
    }
    await runRegistrationLoop(
      () =>
        withMaintenanceLease(pool, () =>
          service.cycle(limit, () => new Date(), stop.signal),
        ),
      intervalMs,
      stop.signal,
      (result) => console.log(JSON.stringify(result)),
      'PURGE_WORK_FAILED',
    );
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await pool.end();
  }
}
main().catch((error: unknown) => {
  console.error(
    JSON.stringify({ status: 'error', code: purgeErrorCode(error) }),
  );
  process.exitCode = 1;
});
