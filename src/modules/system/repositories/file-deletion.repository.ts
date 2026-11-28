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

/**
 * A privacy resolution with `bloqueo_hasta` in the future holds every file
 * attached to its request. The resolution row carries the grounds
 * (`fundamento`), scope (request and `datos_conservados`) and expiry, is
 * immutable, and its author is recorded by the audit trigger. A null expiry
 * means no hold. Held files stay `PENDIENTE_BORRADO` and are not touched.
 */
const HELD = `EXISTS (
  SELECT 1 FROM criterika.adjuntos_privacidad ap
  JOIN criterika.resoluciones_privacidad r ON r.solicitud_id = ap.solicitud_id
  WHERE ap.archivo_id = a.id AND r.bloqueo_hasta > $1)`;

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

  /**
   * Scheduled files whose wait is over and that are not held, oldest first.
   * Takes no lock. The hold is evaluated at `now`, when deletion happens, so
   * a hold created after scheduling still protects the file.
   */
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
      `SELECT a.id, a.clave_objeto FROM criterika.archivos a
       WHERE a.estado = 'PENDIENTE_BORRADO' AND a.uso = '${USE}'
         AND (a.eliminar_despues_de IS NULL OR a.eliminar_despues_de <= $1)
         AND NOT (a.id = ANY($3::uuid[]))
         AND NOT ${HELD}
       ORDER BY a.eliminar_despues_de NULLS FIRST, a.id
       LIMIT $2`,
      [now, limit, [...exclude]],
    );
    return rows.map((row) => ({ id: row.id, objectKey: row.clave_objeto }));
  }

  /** Due files that a justified hold keeps pending, for reporting. */
  async countHeld(tx: PoolClient, now: Date): Promise<number> {
    assertDate(now);
    const { rows } = await tx.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM criterika.archivos a
       WHERE a.estado = 'PENDIENTE_BORRADO' AND a.uso = '${USE}'
         AND (a.eliminar_despues_de IS NULL OR a.eliminar_despues_de <= $1)
         AND ${HELD}`,
      [now],
    );
    return Number(rows[0]?.total ?? 0);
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
