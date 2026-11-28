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
    const service = new TemporaryDataPurgeService(
      new TransactionRunner(pool),
      new PostgresTemporaryDataPurgeRepository(),
      new PostgresSessionRetentionRepository(),
      new PostgresIdempotencyRetentionRepository(),
      new PostgresTaskStatusRepository(),
      policy,
    );
    if (once) {
      const result = await service.cycle(limit);
      console.log(JSON.stringify(result));
      if (result.failures.length) process.exitCode = 1;
      return;
    }
    await runRegistrationLoop(
      () => service.cycle(limit, () => new Date(), stop.signal),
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
