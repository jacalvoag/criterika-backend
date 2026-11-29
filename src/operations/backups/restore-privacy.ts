import type { TransactionRunner } from '../../database/transaction-runner.js';
import { SignedDeletionLedger } from './deletion-ledger.js';
import { eraseAccount } from '../privacy/account-erasure.js';
import {
  maintenanceContext,
  eraseAccountObjects,
} from '../privacy/deletion-work.js';
import { PrivacyOperationError } from '../privacy/admin-authorization.js';
import { retentionGate } from '../../modules/system/repositories/integral-retention.repository.js';
import type { ObjectStorage } from '../../modules/system/object-storage.port.js';
/** Call only against an isolated restore target; a failed phase leaves its SQL gate closed. */
export class RestorePrivacy {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly ledger: SignedDeletionLedger,
    private readonly storage: ObjectStorage,
    private readonly resourceId: string,
  ) {}
  async apply(snapshotCreatedAt: Date, clock = () => new Date()) {
    if (!Number.isFinite(+snapshotCreatedAt) || +snapshotCreatedAt > +clock())
      throw new PrivacyOperationError('RESTORE_SOURCE_INVALID');
    await this.runner.run(maintenanceContext(), (tx) =>
      tx.query(
        "UPDATE control_sql.puerta_restauracion SET estado='BLOQUEADA',verificada_en=NULL",
      ),
    );
    const initial = await this.ledger.read(true);
    if (
      initial.document.retiredBefore &&
      +snapshotCreatedAt <= Date.parse(initial.document.retiredBefore)
    )
      throw new PrivacyOperationError('RESTORE_SOURCE_TOO_OLD');
    if (initial.document.records.some((row) => !row.purgedAt))
      throw new PrivacyOperationError('RESTORE_DELETION_PENDING');
    for (const row of initial.document.records) {
      await this.runner.run(maintenanceContext(), async (tx) => {
        await retentionGate(tx);
        await tx.query(
          "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
          [row.accountId],
        );
      });
      if (
        !(await eraseAccountObjects(
          this.runner,
          this.storage,
          row.accountId,
          clock,
        ))
      )
        throw new PrivacyOperationError('RESTORE_FILES_PENDING_RETRY');
      await this.runner.run(maintenanceContext(), async (tx) => {
        await eraseAccount(tx, row.accountId, clock());
        await tx.query(
          `INSERT INTO criterika.controles_eliminacion(id,sujeto_tecnico_id,clave_control_externo,registrado_en,confirmado_fuera_respaldo_en,purga_confirmada_en,expira_en) VALUES($1,$2,$1::uuid::text,$3,$4,$5,CASE WHEN $5::timestamptz IS NULL THEN NULL ELSE $5::timestamptz+interval '60 days' END) ON CONFLICT(sujeto_tecnico_id) DO NOTHING`,
          [
            row.id,
            row.accountId,
            new Date(row.registeredAt),
            clock(),
            row.purgedAt ? new Date(row.purgedAt) : null,
          ],
        );
      });
    }
    const final = await this.ledger.read(true);
    if (final.document.revision !== initial.document.revision)
      throw new PrivacyOperationError('RESTORE_LEDGER_CHANGED_RETRY');
    await this.runner.run(maintenanceContext(), async (tx) => {
      for (const row of final.document.records)
        if (
          (
            await tx.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
              row.accountId,
            ])
          ).rowCount
        )
          throw new PrivacyOperationError('RESTORE_EXCLUSION_INCOMPLETE');
      await tx.query(
        "UPDATE control_sql.puerta_restauracion SET estado='ABIERTA',registro_revision=$1,registro_sha256=$2,verificada_en=$3,destino_recurso_id=$4 WHERE singleton",
        [final.document.revision, final.sha256, clock(), this.resourceId],
      );
    });
    return {
      status: 'RESTORE_VERIFIED',
      excluded: final.document.records.length,
      revision: final.document.revision,
    };
  }
}
export async function assertPrivacyReady(
  runner: TransactionRunner,
  ledger: SignedDeletionLedger,
  resourceId: string,
) {
  const external = await ledger.read(true);
  await runner.read(async (tx) => {
    const gate = (
      await tx.query(
        'SELECT estado,registro_revision,destino_recurso_id FROM control_sql.puerta_restauracion WHERE singleton',
      )
    ).rows[0];
    if (
      gate?.estado !== 'ABIERTA' ||
      !gate.registro_revision ||
      gate.destino_recurso_id !== resourceId ||
      external.document.revision < Number(gate.registro_revision)
    )
      throw new PrivacyOperationError('RESTORE_GATE_CLOSED');
    if (
      !(
        await tx.query(
          'SELECT control_sql.registro_completo($1::uuid[]) AS ok',
          [external.document.records.map((row) => row.id)],
        )
      ).rows[0]?.ok
    )
      throw new PrivacyOperationError('LEDGER_INCOMPLETE');
    for (const record of external.document.records)
      if (
        (
          await tx.query(
            "SELECT 1 FROM criterika.cuentas WHERE id=$1 AND situacion_operativa='HABILITADA'",
            [record.accountId],
          )
        ).rowCount
      )
        throw new PrivacyOperationError('RESTORE_EXCLUSION_INCOMPLETE');
  });
}
