import { randomUUID } from 'node:crypto';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import { retentionGate } from '../../modules/system/repositories/integral-retention.repository.js';
import { PostgresTaskStatusRepository } from '../../modules/system/repositories/task-status.repository.js';
import { enqueueCancellation } from '../privacy/privacy-cases.js';
import { maintenanceContext } from '../privacy/deletion-work.js';
export interface InactivityMail {
  send(to: string, messageId: string): Promise<void>;
}
const OLD = `c.rol='JUGADOR' AND c.situacion_operativa='HABILITADA' AND ((c.ultimo_uso_personal_en AT TIME ZONE 'UTC')+interval '24 months') AT TIME ZONE 'UTC'<=$1`;
/** A durable notice, an actual SMTP acknowledgement, then thirty full days. */
export class InactivityWork {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly mail: InactivityMail,
  ) {}
  async cycle(limit = 100, clock = () => new Date(), signal?: AbortSignal) {
    const result = {
      sent: 0,
      enqueued: 0,
      pending: 0,
      failures: [] as string[],
    };
    await this.runner.run(maintenanceContext(), async (tx) => {
      await retentionGate(tx);
      await tx.query(
        `INSERT INTO control_sql.avisos_inactividad(cuenta_id,actividad_referencia,creado_en)
    SELECT c.id,c.ultimo_uso_personal_en,$1 FROM criterika.cuentas c WHERE ${OLD} AND c.correo_confirmado_en IS NOT NULL ORDER BY c.ultimo_uso_personal_en,c.id LIMIT $2 ON CONFLICT DO NOTHING`,
        [clock(), limit],
      );
      await tx.query(
        `DELETE FROM control_sql.avisos_inactividad a USING criterika.cuentas c WHERE a.cuenta_id=c.id AND a.actividad_referencia<c.ultimo_uso_personal_en AND (a.reservado_en IS NULL OR a.reservado_en<$1::timestamptz-interval '5 minutes')`,
        [clock()],
      );
    });
    const candidates = await this.runner.read(
      async (tx) =>
        (
          await tx.query<{ id: string; cuenta_id: string }>(
            `SELECT id,cuenta_id FROM control_sql.avisos_inactividad WHERE aceptado_smtp_en IS NULL AND (reservado_en IS NULL OR reservado_en<$1::timestamptz-interval '1 hour') ORDER BY creado_en,id LIMIT $2`,
            [clock(), limit],
          )
        ).rows,
    );
    for (const row of candidates) {
      if (signal?.aborted) break;
      const nonce = randomUUID();
      const to = await this.runner.run(maintenanceContext(), async (tx) => {
        await retentionGate(tx);
        await tx.query(
          'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
          [row.cuenta_id],
        );
        const at = clock();
        const current = (
          await tx.query<{ correo_presentacion: string }>(
            `SELECT c.correo_presentacion FROM criterika.cuentas c JOIN control_sql.avisos_inactividad a ON a.cuenta_id=c.id WHERE ${OLD} AND a.id=$2 AND a.actividad_referencia=c.ultimo_uso_personal_en AND a.aceptado_smtp_en IS NULL AND (a.reservado_en IS NULL OR a.reservado_en<$1::timestamptz-interval '1 hour')`,
            [at, row.id],
          )
        ).rows[0];
        if (!current) return null;
        await tx.query(
          'UPDATE control_sql.avisos_inactividad SET reserva=$2,reservado_en=$3,intentos=intentos+1 WHERE id=$1',
          [row.id, nonce, at],
        );
        return current.correo_presentacion;
      });
      if (!to) continue;
      try {
        await this.mail.send(to, row.id); // network, no transaction
        await this.runner.run(maintenanceContext(), async (tx) => {
          await retentionGate(tx);
          await tx.query(
            'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
            [row.cuenta_id],
          );
          const at = clock();
          const ack = await tx.query(
            `UPDATE control_sql.avisos_inactividad a SET aceptado_smtp_en=$3,vence_en=$3::timestamptz+interval '30 days',codigo_error=NULL
      FROM criterika.cuentas c WHERE a.id=$1 AND a.reserva=$2 AND c.id=a.cuenta_id AND c.ultimo_uso_personal_en=a.actividad_referencia AND c.situacion_operativa='HABILITADA' RETURNING a.vence_en`,
            [row.id, nonce, at],
          );
          if (ack.rowCount)
            await tx.query(
              'UPDATE criterika.cuentas SET aviso_inactividad_en=$2,eliminacion_inactividad_prevista_en=$3 WHERE id=$1',
              [row.cuenta_id, at, ack.rows[0].vence_en],
            );
        });
        result.sent++;
      } catch {
        result.failures.push('INACTIVITY_NOTIFICATION_FAILED');
        await this.runner.run(maintenanceContext(), (tx) =>
          tx.query(
            "UPDATE control_sql.avisos_inactividad SET codigo_error='INACTIVITY_NOTIFICATION_FAILED' WHERE id=$1 AND reserva=$2",
            [row.id, nonce],
          ),
        );
      }
    }
    const due = await this.runner.read(
      async (tx) =>
        (
          await tx.query<{ id: string; cuenta_id: string }>(
            'SELECT id,cuenta_id FROM control_sql.avisos_inactividad WHERE aceptado_smtp_en IS NOT NULL AND vence_en<=$1 ORDER BY vence_en,id LIMIT $2',
            [clock(), limit],
          )
        ).rows,
    );
    for (const row of due)
      try {
        if (signal?.aborted) break;
        const enqueued = await this.runner.run(
          maintenanceContext(),
          async (tx) => {
            await retentionGate(tx);
            await tx.query(
              'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
              [row.cuenta_id],
            );
            const at = clock();
            const eligible = await tx.query(
              `SELECT 1 FROM criterika.cuentas c JOIN control_sql.avisos_inactividad a ON a.cuenta_id=c.id WHERE ${OLD} AND a.id=$2 AND c.ultimo_uso_personal_en=a.actividad_referencia AND a.aceptado_smtp_en IS NOT NULL AND a.vence_en<=$1 AND a.vence_en>=a.aceptado_smtp_en+interval '30 days'`,
              [at, row.id],
            );
            if (!eligible.rowCount) return false;
            await enqueueCancellation(tx, row.cuenta_id, null, at);
            return true;
          },
        );
        if (enqueued) result.enqueued++;
      } catch {
        result.failures.push('INACTIVITY_ENQUEUE_FAILED');
      }
    result.pending = await this.runner.read(async (tx) =>
      Number(
        (
          await tx.query(
            `SELECT count(*) FROM criterika.cuentas c LEFT JOIN control_sql.avisos_inactividad a ON c.id=a.cuenta_id AND a.actividad_referencia=c.ultimo_uso_personal_en WHERE ${OLD} AND (a.id IS NULL OR a.aceptado_smtp_en IS NULL OR a.vence_en<=$1)`,
            [clock()],
          )
        ).rows[0].count,
      ),
    );
    await this.runner.run(maintenanceContext(), (tx) =>
      new PostgresTaskStatusRepository().record(
        tx,
        'INACTIVIDAD',
        {
          estado: result.failures.length
            ? 'ERROR'
            : result.pending
              ? 'PENDIENTE'
              : 'OK',
          pendientes: result.pending,
          codigoError: result.failures[0] ?? null,
        },
        clock(),
      ),
    );
    return result;
  }
}
