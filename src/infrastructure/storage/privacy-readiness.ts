import type { Pool } from 'pg';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { backupRuntime } from '../../operations/backups/backup-runtime.js';
import { assertPrivacyReady } from '../../operations/backups/restore-privacy.js';
/** A restored database must match its real RDS resource ID, not an old SQL boolean. */
export async function createPrivacyReadiness(pool: Pool) {
  const runner = new TransactionRunner(pool),
    runtime = await backupRuntime(runner);
  return () => assertPrivacyReady(runner, runtime.ledger, runtime.resourceId);
}
