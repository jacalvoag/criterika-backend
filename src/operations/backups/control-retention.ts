import type { TransactionRunner } from '../../database/transaction-runner.js';
import { maintenanceContext } from '../privacy/deletion-work.js';
import { retentionGate } from '../../modules/system/repositories/integral-retention.repository.js';
import type { SignedDeletionLedger } from './deletion-ledger.js';
import type { BackupReport } from './backup-inventory.js';
/** Both the backup proof and external exclusion retirement precede the SQL marker deletion. */
export class ControlRetentionWork {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly ledger: SignedDeletionLedger,
    private readonly inventory: () => Promise<BackupReport>,
  ) {}
  async cycle(clock = () => new Date()) {
    const report = await this.inventory(),
      at = clock();
    const due = await this.runner.read(
      async (tx) =>
        (
          await tx.query<{
            id: string;
            sujeto_tecnico_id: string;
            purga_confirmada_en: Date;
          }>(
            `SELECT id,sujeto_tecnico_id,purga_confirmada_en FROM criterika.controles_eliminacion WHERE expira_en<=$1 AND purga_confirmada_en IS NOT NULL ORDER BY expira_en,id LIMIT 100`,
            [at],
          )
        ).rows,
    );
    let pending = 0;
    const failures = [...report.failures];
    if (+at - +report.checkedAt > 300000 || +report.checkedAt > +at)
      failures.push('BACKUP_PROOF_STALE');
    for (const row of due) {
      if (
        failures.length ||
        report.pending ||
        (report.oldestCopy && report.oldestCopy <= row.purga_confirmada_en)
      ) {
        pending++;
        continue;
      }
      try {
        await this.ledger.retire(row.id, report.oldestCopy ?? at);
        await this.runner.run(maintenanceContext(), async (tx) => {
          await retentionGate(tx);
          await tx.query(
            'DELETE FROM control_sql.trabajos_eliminacion WHERE control_id=$1 AND completada_en IS NOT NULL',
            [row.id],
          );
          await tx.query(
            `DELETE FROM criterika.controles_eliminacion WHERE id=$1 AND purga_confirmada_en=$2 AND expira_en<=$3 AND NOT EXISTS(SELECT 1 FROM control_sql.trabajos_eliminacion WHERE control_id=$1 AND completada_en IS NULL)`,
            [row.id, row.purga_confirmada_en, at],
          );
        });
      } catch {
        failures.push('DELETION_CONTROL_RETENTION_FAILED');
        pending++;
      }
    }
    pending =
      report.pending +
      (await this.runner.read(async (tx) =>
        Number(
          (
            await tx.query(
              'SELECT count(*) FROM criterika.controles_eliminacion WHERE expira_en<=$1',
              [at],
            )
          ).rows[0].count,
        ),
      ));
    return { pending, failures };
  }
}
