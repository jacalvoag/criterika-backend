import { assertErasureAllowed } from './erasure-policy.js';
export { assertErasureAllowed } from './erasure-policy.js';
import { recordCaseStep } from './privacy-execution.js';
import { randomUUID } from 'node:crypto';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { ObjectStorage } from '../../modules/system/object-storage.port.js';
import { retentionGate } from '../../modules/system/repositories/integral-retention.repository.js';
import { PostgresTaskStatusRepository } from '../../modules/system/repositories/task-status.repository.js';
import { PrivacyOperationError } from './admin-authorization.js';
import { eraseAccount } from './account-erasure.js';
export interface DeletionRecord {
  id: string;
  accountId: string;
  registeredAt: string;
  purgedAt: string | null;
}
export interface DeletionLedger {
  record(record: DeletionRecord): Promise<void>;
}
interface Job {
  solicitud_id: string | null;
  id: string;
  cuenta_id: string;
  control_id: string;
  creada_en: Date;
  fase: string;
  proveedores_confirmados_en: Date | null;
}
export const maintenanceContext = () => ({
  tipo: 'MANTENIMIENTO' as const,
  requestId: randomUUID(),
  motivo: 'Ejecución operativa de privacidad.',
});
/** Durable phases. An external acknowledgement is always persisted before moving on. */
export class DeletionWork {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly storage: ObjectStorage,
    private readonly ledger: DeletionLedger,
  ) {}
  async cycle(limit = 100, clock = () => new Date(), signal?: AbortSignal) {
    const jobs = await this.runner.read(
      async (tx) =>
        (
          await tx.query<Job>(
            'SELECT * FROM control_sql.trabajos_eliminacion WHERE completada_en IS NULL ORDER BY creada_en,id LIMIT $1',
            [limit],
          )
        ).rows,
    );
    const failures: string[] = [];
    let completed = 0;
    for (const job of jobs) {
      if (signal?.aborted) break;
      try {
        if (await this.execute(job, clock)) completed++;
      } catch (error) {
        const code =
          error instanceof PrivacyOperationError
            ? error.code
            : 'DELETION_EXTERNAL_OR_DATABASE_FAILED';
        failures.push(code);
        await this.runner.run(maintenanceContext(), (tx) =>
          tx.query(
            'UPDATE control_sql.trabajos_eliminacion SET codigo_error=$2 WHERE id=$1',
            [job.id, code],
          ),
        );
      }
    }
    const pending = await this.runner.read(async (tx) =>
      Number(
        (
          await tx.query(
            'SELECT count(*) FROM control_sql.trabajos_eliminacion WHERE completada_en IS NULL',
          )
        ).rows[0].count,
      ),
    );
    await this.runner.run(maintenanceContext(), (tx) =>
      new PostgresTaskStatusRepository().record(
        tx,
        'ELIMINACIONES',
        {
          estado: failures.length ? 'ERROR' : pending ? 'PENDIENTE' : 'OK',
          pendientes: pending,
          codigoError: failures[0] ?? null,
        },
        clock(),
      ),
    );
    return { completed, pending, failures };
  }
  private async execute(job: Job, clock: () => Date) {
    // Idempotent external write survives uncertain SQL acknowledgements and process restarts.
    await this.ledger.record({
      id: job.control_id,
      accountId: job.cuenta_id,
      registeredAt: job.creada_en.toISOString(),
      purgedAt: null,
    });
    await this.runner.run(maintenanceContext(), async (tx) => {
      await retentionGate(tx);
      await assertErasureAllowed(tx, job.cuenta_id, clock());
      await tx.query(
        'UPDATE criterika.controles_eliminacion SET confirmado_fuera_respaldo_en=COALESCE(confirmado_fuera_respaldo_en,$2) WHERE id=$1',
        [job.control_id, clock()],
      );
      await tx.query(
        "UPDATE control_sql.trabajos_eliminacion SET fase='ARCHIVOS',codigo_error=NULL WHERE id=$1",
        [job.id],
      );
    });
    // Cancellation is already committed. Wait for the existing sender's account lease,
    // without holding account/row locks, before accepting provider erasure evidence.
    await this.runner.run(maintenanceContext(), async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('criterika:security-mail:'||$1::uuid::text,0))",
        [job.cuenta_id],
      );
      await tx.query(
        'UPDATE criterika.desafios_verificacion SET mensaje_envio_cifrado=NULL WHERE cuenta_id=$1',
        [job.cuenta_id],
      );
    });
    await this.runner.run(maintenanceContext(), (tx) =>
      recordCaseStep(tx, job.solicitud_id, 'RESPALDOS', clock()),
    );
    if (
      !(await eraseAccountObjects(
        this.runner,
        this.storage,
        job.cuenta_id,
        clock,
      ))
    )
      return false;
    await this.runner.run(maintenanceContext(), (tx) =>
      recordCaseStep(tx, job.solicitud_id, 'ARCHIVOS', clock()),
    );
    // Provider/Gmail erasure has an explicit authenticated, hashed receipt, never a simulated success.
    const ready = await this.runner.run(maintenanceContext(), async (tx) => {
      await tx.query(
        "UPDATE control_sql.trabajos_eliminacion SET fase='PROVEEDORES' WHERE id=$1",
        [job.id],
      );
      return (
        (
          await tx.query(
            'SELECT proveedores_confirmados_en FROM control_sql.trabajos_eliminacion WHERE id=$1',
            [job.id],
          )
        ).rows[0]?.proveedores_confirmados_en != null
      );
    });
    if (!ready) return false;
    await this.runner.run(maintenanceContext(), (tx) =>
      recordCaseStep(tx, job.solicitud_id, 'TERCEROS', clock()),
    );
    const purged = await this.runner.run(maintenanceContext(), async (tx) => {
      await retentionGate(tx);
      await assertErasureAllowed(tx, job.cuenta_id, clock());
      const at = clock();
      await eraseAccount(tx, job.cuenta_id, at);
      await tx.query(
        "UPDATE criterika.controles_eliminacion SET purga_confirmada_en=COALESCE(purga_confirmada_en,$2),expira_en=COALESCE(expira_en,$2::timestamptz+interval '60 days') WHERE id=$1",
        [job.control_id, at],
      );
      await tx.query(
        "UPDATE control_sql.trabajos_eliminacion SET fase='DATOS',codigo_error=NULL WHERE id=$1",
        [job.id],
      );
      return (
        await tx.query(
          'SELECT purga_confirmada_en FROM criterika.controles_eliminacion WHERE id=$1',
          [job.control_id],
        )
      ).rows[0].purga_confirmada_en as Date;
    });
    await this.ledger.record({
      id: job.control_id,
      accountId: job.cuenta_id,
      registeredAt: job.creada_en.toISOString(),
      purgedAt: purged.toISOString(),
    });
    await this.runner.run(maintenanceContext(), (tx) =>
      tx.query(
        "UPDATE control_sql.trabajos_eliminacion SET fase='COMPLETADA',completada_en=$2,codigo_error=NULL WHERE id=$1",
        [job.id, purged],
      ),
    );
    return true;
  }
}
export async function eraseAccountObjects(
  runner: TransactionRunner,
  storage: ObjectStorage,
  accountId: string,
  clock = () => new Date(),
) {
  const files = await runner.run(maintenanceContext(), async (tx) => {
    await retentionGate(tx);
    await assertErasureAllowed(tx, accountId, clock());
    return (
      await tx.query<{ id: string; clave_objeto: string }>(
        `SELECT DISTINCT a.id,a.clave_objeto FROM criterika.archivos a
    WHERE a.estado<>'BORRADO' AND (a.propietario_cuenta_id=$1 OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE ap.archivo_id=a.id AND s.titular_cuenta_id=$1)) ORDER BY a.id LIMIT 100`,
        [accountId],
      )
    ).rows;
  });
  for (const file of files) {
    const nonce = randomUUID();
    const claimed = await runner.run(maintenanceContext(), async (tx) => {
      await retentionGate(tx);
      await assertErasureAllowed(tx, accountId, clock());
      return (
        (
          await tx.query(
            `UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$3,reserva_borrado=$2,reservada_en=$3 WHERE id=$1 AND estado<>'BORRADO' AND (reservada_en IS NULL OR reservada_en<=$3::timestamptz-interval '5 minutes')`,
            [file.id, nonce, clock()],
          )
        ).rowCount === 1
      );
    });
    if (!claimed) throw new PrivacyOperationError('FILE_RESERVATION_BUSY');
    try {
      await storage.delete(file.clave_objeto);
    } catch {
      await runner.run(maintenanceContext(), (tx) =>
        tx.query(
          'UPDATE criterika.archivos SET reservada_en=NULL WHERE id=$1 AND reserva_borrado=$2',
          [file.id, nonce],
        ),
      );
      throw new PrivacyOperationError('FILE_DELETION_FAILED');
    }
    await runner.run(maintenanceContext(), async (tx) => {
      await retentionGate(tx);
      const changed = await tx.query(
        `UPDATE criterika.archivos SET estado='BORRADO',clave_objeto=NULL,sha256=NULL,reserva_borrado=NULL,reservada_en=NULL,borrado_en=$3 WHERE id=$1 AND reserva_borrado=$2`,
        [file.id, nonce, clock()],
      );
      if (changed.rowCount !== 1)
        throw new PrivacyOperationError('FILE_ACKNOWLEDGEMENT_LOST');
    });
  }
  return runner.read(
    async (tx) =>
      !(
        await tx.query(
          `SELECT 1 FROM criterika.archivos a WHERE a.estado<>'BORRADO' AND (a.propietario_cuenta_id=$1 OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE ap.archivo_id=a.id AND s.titular_cuenta_id=$1)) LIMIT 1`,
          [accountId],
        )
      ).rowCount,
  );
}
