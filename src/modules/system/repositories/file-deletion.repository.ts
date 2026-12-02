import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

const MAX_BATCH = 500;
/**
 * Privacy evidence and content media (card images and unit illustrations).
 * Content media enters `PENDIENTE_BORRADO` only when nothing references it
 * (administrative deletion and orphan scheduling check that under lock), and
 * a card cannot reference a file that is not active.
 */
const USES = `('EVIDENCIA_PRIVACIDAD','CARTA_BASE','EVOLUCION','ILUSTRACION_UNIDAD')`;
/** Only privacy evidence can be scheduled through `requestDeletion`. */
const USE = 'EVIDENCIA_PRIVACIDAD';
/**
 * Files the worker deletes once pending and due: every use in `USES` (their
 * own scheduling already checked references), plus avatars that no account
 * references any more (replaced, removed, or registered by an upload that was
 * never confirmed). The current avatar is re-checked here, at deletion time.
 */
const DELETABLE = `(a.uso IN ${USES} OR (a.uso = 'AVATAR' AND NOT EXISTS (
  SELECT 1 FROM criterika.cuentas c WHERE c.avatar_archivo_id = a.id)))`;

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
const HELD = `(EXISTS (
  SELECT 1 FROM criterika.adjuntos_privacidad ap
  JOIN criterika.resoluciones_privacidad r ON r.solicitud_id = ap.solicitud_id
  WHERE ap.archivo_id = a.id AND r.bloqueo_hasta > $1)
 OR control_sql.retencion_bloqueada('ADJUNTOS',a.id,a.propietario_cuenta_id,$1)
 OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
  WHERE ap.archivo_id=a.id AND control_sql.retencion_bloqueada('SOLICITUD',s.id,s.titular_cuenta_id,$1)))`;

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
       WHERE a.estado = 'PENDIENTE_BORRADO' AND ${DELETABLE}
         AND (a.eliminar_despues_de IS NULL OR a.eliminar_despues_de <= $1)
         AND NOT (a.id = ANY($3::uuid[]))
         AND NOT ${HELD}
         AND (a.reservada_en IS NULL OR a.reservada_en <= $1 - interval '5 minutes')
         AND NOT control_sql.retencion_bloqueada('ADJUNTOS',a.id,a.propietario_cuenta_id,$1)
         AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
           WHERE ap.archivo_id=a.id AND control_sql.retencion_bloqueada('SOLICITUD',s.id,s.titular_cuenta_id,$1))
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
       WHERE a.estado = 'PENDIENTE_BORRADO' AND ${DELETABLE}
         AND (a.eliminar_despues_de IS NULL OR a.eliminar_despues_de <= $1)
         AND ${HELD}`,
      [now],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** Persist a reservation before leaving SQL. New holds/references cannot race the binary deletion. */
  async reserve(
    tx: PoolClient,
    fileId: string,
    now: Date,
  ): Promise<(DueFile & { reservation: string }) | null> {
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0))",
    );
    const due = await this.listDue(tx, now, 500);
    if (!due.some((file) => file.id === fileId)) return null;
    const reservation = randomUUID();
    const { rows } = await tx.query<{ id: string; clave_objeto: string }>(
      `UPDATE criterika.archivos SET reserva_borrado=$2,reservada_en=$3
       WHERE id=$1 AND estado='PENDIENTE_BORRADO'
       RETURNING id,clave_objeto`,
      [fileId, reservation, now],
    );
    const row = rows[0];
    return row
      ? { id: row.id, objectKey: row.clave_objeto, reservation }
      : null;
  }

  /** Keep the reservation as a hold barrier, but let the next cycle reconcile the uncertain delete. */
  async retryLater(
    tx: PoolClient,
    fileId: string,
    reservation: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE criterika.archivos SET reservada_en=NULL WHERE id=$1 AND reserva_borrado=$2 AND estado='PENDIENTE_BORRADO'`,
      [fileId, reservation],
    );
  }

  /** The token prevents a late process from acknowledging somebody else's reservation. */
  async markDeleted(
    tx: PoolClient,
    fileId: string,
    reservation: string,
  ): Promise<boolean> {
    await tx.query("SELECT set_config('criterika.purga','true',true)");
    const { rowCount } = await tx.query(
      `UPDATE criterika.archivos SET estado='BORRADO',clave_objeto=NULL,sha256=NULL,
         ancho=NULL,alto=NULL,reserva_borrado=NULL,reservada_en=NULL,borrado_en=clock_timestamp()
       WHERE id=$1 AND reserva_borrado=$2 AND estado='PENDIENTE_BORRADO'`,
      [fileId, reservation],
    );
    return rowCount === 1;
  }
}
