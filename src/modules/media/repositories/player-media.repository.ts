import type { PoolClient } from 'pg';
import type { ImageContentType } from '../image-sanitizer.js';

/** MediaInfo of the OpenAPI contract. */
export interface MediaInfoView {
  id: string;
  tipoContenido: string;
  bytes: number;
  creadoEn: string;
  ancho: number | null;
  alto: number | null;
}

export interface NewAvatarFile {
  objectKey: string;
  contentType: ImageContentType;
  bytes: number;
  width: number;
  height: number;
  sha256: Buffer;
}

export interface ReadableMedia {
  objectKey: string;
  contentType: string;
  bytes: number;
  sha256: Buffer;
}

export type AdminMediaUse =
  | 'CARTA_BASE'
  | 'EVOLUCION'
  | 'ILUSTRACION_UNIDAD'
  | 'EVIDENCIA_PRIVACIDAD';

export interface AdminReadableMedia extends ReadableMedia {
  use: AdminMediaUse;
  caseId: string | null;
  holderId: string | null;
}

const INFO = `id,tipo_contenido AS "tipoContenido",bytes::int AS bytes,creado_en AS "creadoEn",ancho,alto`;

type InfoRow = Omit<MediaInfoView, 'creadoEn'> & { creadoEn: Date };
const view = (row: InfoRow): MediaInfoView => ({
  ...row,
  creadoEn: row.creadoEn.toISOString(),
});

/**
 * Which player may read a stored file. Mirrors the collection view: a card
 * base image once the card is obtained, a stage image once that stage is
 * obtained, the current own avatar, and the evidence attached to the
 * player's own privacy requests. Anything else (unit illustrations, drafts,
 * other players' files, pending or deleted files) is not readable.
 */
const READABLE = `a.estado='ACTIVO' AND (
  (a.uso='AVATAR' AND a.propietario_cuenta_id=$1
    AND EXISTS(SELECT 1 FROM criterika.cuentas c WHERE c.id=$1 AND c.avatar_archivo_id=a.id))
  OR (a.uso='CARTA_BASE' AND EXISTS(SELECT 1 FROM criterika.cartas k
    JOIN criterika.cartas_obtenidas o ON o.carta_id=k.id AND o.jugador_id=$1
    WHERE k.imagen_base_publicada_id=a.id))
  OR (a.uso='EVOLUCION' AND EXISTS(SELECT 1 FROM criterika.etapas_carta s
    JOIN criterika.evoluciones_obtenidas e ON e.carta_id=s.carta_id AND e.numero_etapa=s.numero AND e.jugador_id=$1
    WHERE s.imagen_publicada_id=a.id))
  OR (a.uso='EVIDENCIA_PRIVACIDAD' AND a.propietario_cuenta_id=$1
    AND EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap
      JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
      WHERE ap.archivo_id=a.id AND s.titular_cuenta_id=$1)))`;

/**
 * Avatar rows in `archivos` and the account reference. SQL and object storage
 * are not one transaction; the protocol is the one of the administrative
 * media (A6):
 *
 * - A new avatar is reserved as `REGISTRADO` with its object key before any
 *   binary is written. Whatever happens next, cleanup finds the object
 *   through that row.
 * - The upload locks the reservation (FOR UPDATE) for the whole write and
 *   activates it in the same transaction. The retention sweep takes stale
 *   reservations with FOR UPDATE SKIP LOCKED, so it never retires one that is
 *   being written; once it retired one, the lock finds nothing and no write
 *   starts.
 * - An unconfirmed reservation is handed to the file deletion worker as
 *   `PENDIENTE_BORRADO`, only while it is still `REGISTRADO`, so a confirmed
 *   avatar whose COMMIT answer was lost is never retired.
 * - A replaced or removed avatar goes back to `PENDIENTE_BORRADO` and the same
 *   worker removes its binary.
 */
export class PostgresPlayerMediaRepository {
  async stageAvatar(
    tx: PoolClient,
    ownerId: string,
    file: NewAvatarFile,
  ): Promise<MediaInfoView> {
    const { rows } = await tx.query<InfoRow>(
      `INSERT INTO criterika.archivos
       (clave_objeto,uso,propietario_cuenta_id,tipo_contenido,bytes,ancho,alto,sha256,estado)
       VALUES ($1,'AVATAR',$2,$3,$4,$5,$6,$7,'REGISTRADO') RETURNING ${INFO}`,
      [
        file.objectKey,
        ownerId,
        file.contentType,
        file.bytes,
        file.width,
        file.height,
        file.sha256,
      ],
    );
    return view(rows[0]);
  }

  /**
   * Holds the reservation until the transaction ends. False when the sweep or
   * an abandon already changed it: then nothing may be written.
   */
  async lockReservation(
    tx: PoolClient,
    ownerId: string,
    fileId: string,
    objectKey: string,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.archivos
       WHERE id=$1 AND propietario_cuenta_id=$2 AND uso='AVATAR'
         AND estado='REGISTRADO' AND clave_objeto=$3
       FOR UPDATE`,
      [fileId, ownerId, objectKey],
    );
    return rowCount === 1;
  }

  /**
   * Hands an unconfirmed reservation to the deletion worker after `notBefore`.
   * Conditional on `REGISTRADO`: it never touches a confirmed avatar.
   */
  async abandonAvatar(
    tx: PoolClient,
    ownerId: string,
    fileId: string,
    notBefore: Date,
  ): Promise<void> {
    await tx.query(
      `UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$3
       WHERE id=$1 AND propietario_cuenta_id=$2 AND uso='AVATAR' AND estado='REGISTRADO'`,
      [fileId, ownerId, notBefore],
    );
  }

  /**
   * The caller already holds the account row lock and the reservation lock.
   * GONE: the file is not this owner's or is no longer a reservation.
   */
  async activateAvatar(
    tx: PoolClient,
    ownerId: string,
    fileId: string,
    now: Date,
  ): Promise<'ACTIVATED' | 'GONE'> {
    const activated = await tx.query(
      `UPDATE criterika.archivos SET estado='ACTIVO',eliminar_despues_de=NULL
       WHERE id=$1 AND propietario_cuenta_id=$2 AND uso='AVATAR' AND estado='REGISTRADO'`,
      [fileId, ownerId],
    );
    if (activated.rowCount !== 1) return 'GONE';
    const previous = await this.swap(tx, ownerId, fileId);
    if (previous) await this.retire(tx, previous, now);
    return 'ACTIVATED';
  }

  /** False when the account had no avatar; then nothing changes. */
  async removeAvatar(
    tx: PoolClient,
    ownerId: string,
    now: Date,
  ): Promise<boolean> {
    const previous = await this.swap(tx, ownerId, null);
    if (!previous) return false;
    await this.retire(tx, previous, now);
    return true;
  }

  async findReadable(
    tx: PoolClient,
    actorId: string,
    mediaId: string,
  ): Promise<ReadableMedia | null> {
    const { rows } = await tx.query<ReadableMedia>(
      `SELECT a.clave_objeto AS "objectKey",a.tipo_contenido AS "contentType",a.bytes::int AS bytes,a.sha256
       FROM criterika.archivos a WHERE a.id=$2 AND ${READABLE}`,
      [actorId, mediaId],
    );
    return rows[0] ?? null;
  }

  /**
   * What an administrator may be shown. Content media (card, stage and unit
   * images) once active, whether or not a player can see them yet; private
   * evidence only while attached to a privacy case, with the case and holder
   * so the access can be recorded. Avatars and any other use are never read
   * through this path.
   */
  async findAdminReadable(
    tx: PoolClient,
    mediaId: string,
  ): Promise<AdminReadableMedia | null> {
    const { rows } = await tx.query<AdminReadableMedia>(
      `SELECT a.clave_objeto AS "objectKey",a.tipo_contenido AS "contentType",a.bytes::int AS bytes,a.sha256,
              a.uso AS "use",c.solicitud_id AS "caseId",c.titular AS "holderId"
       FROM criterika.archivos a
       LEFT JOIN LATERAL (
         SELECT ap.solicitud_id,s.titular_cuenta_id AS titular
         FROM criterika.adjuntos_privacidad ap
         JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
         WHERE ap.archivo_id=a.id ORDER BY ap.aportado_en,ap.solicitud_id LIMIT 1) c ON true
       WHERE a.id=$1 AND a.estado='ACTIVO'
         AND (a.uso IN ('CARTA_BASE','EVOLUCION','ILUSTRACION_UNIDAD')
              OR (a.uso='EVIDENCIA_PRIVACIDAD' AND c.solicitud_id IS NOT NULL))`,
      [mediaId],
    );
    return rows[0] ?? null;
  }

  /**
   * Records that an administrator read the evidence of a case whose holder
   * has an account. The function checks the administrative context itself.
   */
  async recordEvidenceAccess(
    tx: PoolClient,
    holderId: string,
    caseId: string,
  ): Promise<void> {
    await tx.query(
      'SELECT criterika.registrar_acceso_datos_personales($1::uuid,$2::uuid)',
      [holderId, caseId],
    );
  }

  /** Returns the previous avatar. Only changes the row (and its version) when the value changes. */
  private async swap(
    tx: PoolClient,
    ownerId: string,
    fileId: string | null,
  ): Promise<string | null> {
    const { rows } = await tx.query<{ previous: string | null }>(
      `UPDATE criterika.cuentas c SET avatar_archivo_id=$2,version=c.version+1
       FROM (SELECT avatar_archivo_id FROM criterika.cuentas WHERE id=$1) p
       WHERE c.id=$1 AND c.rol='JUGADOR' AND p.avatar_archivo_id IS DISTINCT FROM $2::uuid
       RETURNING p.avatar_archivo_id AS previous`,
      [ownerId, fileId],
    );
    return rows[0]?.previous ?? null;
  }

  private async retire(tx: PoolClient, fileId: string, now: Date) {
    await tx.query(
      `UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$2
       WHERE id=$1 AND uso='AVATAR' AND estado='ACTIVO'`,
      [fileId, now],
    );
  }
}
