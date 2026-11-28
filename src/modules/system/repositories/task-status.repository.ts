import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import type { TaskOutcome } from '../depuracion-status.js';

export type TaskName =
  | 'INTENTOS'
  | 'DEPURACION'
  | 'INCONSISTENCIAS'
  | 'INACTIVIDAD'
  | 'ELIMINACIONES';

/**
 * Writes the state of one of the five fixed `estados_tareas` rows. It never
 * creates rows, and `ultimo_exito_en` moves only when the outcome is `OK`.
 */
export class PostgresTaskStatusRepository {
  async record(
    tx: PoolClient,
    name: TaskName,
    outcome: TaskOutcome,
    ranAt: Date,
  ): Promise<void> {
    if (
      !Number.isFinite(ranAt.getTime()) ||
      !Number.isSafeInteger(outcome.pendientes) ||
      outcome.pendientes < 0 ||
      (outcome.estado === 'ERROR') !== (outcome.codigoError !== null)
    )
      throw new PersistenceInvariantError();
    const { rowCount } = await tx.query(
      `UPDATE criterika.estados_tareas
       SET ultima_ejecucion_en = $2,
           ultimo_exito_en = CASE WHEN $3 = 'OK' THEN $2 ELSE ultimo_exito_en END,
           estado = $3, pendientes = $4, codigo_error = $5
       WHERE nombre = $1`,
      [name, ranAt, outcome.estado, outcome.pendientes, outcome.codigoError],
    );
    if (rowCount !== 1) throw new PersistenceInvariantError();
  }
}
