import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

const MAX_BATCH = 500;
/**
 * Only privacy evidence is covered. Other uses are referenced by cards,
 * stages and avatars, and need their own rule before they can be deleted.
 */
const USE = 'EVIDENCIA_PRIVACIDAD';

export interface DueFile {
  id: string;
  objectKey: string;
}

function assertDate(value: Date): void {
  if (!Number.isFinite(value.getTime())) throw new PersistenceInvariantError();
}

/**
 * SQL side of a two-phase file deletion. The row in `archivos` is kept (other
 * tables reference it with `RESTRICT`); only its state moves
 * `REGISTRADO|ACTIVO -> PENDIENTE_BORRADO -> BORRADO`. `BORRADO` is written
 * only after the storage confirmed the binary is gone, so a failure at any
 * point leaves `PENDIENTE_BORRADO` and the next run retries. The caller owns
 * transactions and must not hold one open while talking to storage.
 */
export class PostgresFileDeletionRepository {
  /** Returns false when the file is not eligible or is already scheduled. */
  async requestDeletion(
    tx: PoolClient,
    fileId: string,
    notBefore: Date,
  ): Promise<boolean> {
    assertDate(notBefore);
    const { rowCount } = await tx.query(
      `UPDATE criterika.archivos
       SET estado = 'PENDIENTE_BORRADO', eliminar_despues_de = $2
       WHERE id = $1 AND uso = '${USE}' AND estado IN ('REGISTRADO','ACTIVO')`,
      [fileId, notBefore],
    );
    return rowCount === 1;
  }

  /** Scheduled files whose wait is over, oldest first. Takes no lock. */
  async listDue(
    tx: PoolClient,
    now: Date,
    limit: number,
    exclude: readonly string[] = [],
  ): Promise<DueFile[]> {
    assertDate(now);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH)
      throw new PersistenceInvariantError();
    const { rows } = await tx.query<{ id: string; clave_objeto: string }>(
      `SELECT id, clave_objeto FROM criterika.archivos
       WHERE estado = 'PENDIENTE_BORRADO' AND uso = '${USE}'
         AND (eliminar_despues_de IS NULL OR eliminar_despues_de <= $1)
         AND NOT (id = ANY($3::uuid[]))
       ORDER BY eliminar_despues_de NULLS FIRST, id
       LIMIT $2`,
      [now, limit, [...exclude]],
    );
    return rows.map((row) => ({ id: row.id, objectKey: row.clave_objeto }));
  }

  /** Call only after storage confirmed deletion. False if nothing changed. */
  async markDeleted(tx: PoolClient, fileId: string): Promise<boolean> {
    const { rowCount } = await tx.query(
      `UPDATE criterika.archivos SET estado = 'BORRADO'
       WHERE id = $1 AND uso = '${USE}' AND estado = 'PENDIENTE_BORRADO'`,
      [fileId],
    );
    return rowCount === 1;
  }
}
