import type { PoolClient } from 'pg';
import type { MediaInfoView } from '../../media/repositories/player-media.repository.js';
import type { EvidenceContentType } from '../privacy-evidence.js';

/** PrivacyAttachmentInput: five documents per case. */
export const MAX_ATTACHMENTS_PER_CASE = 5;

/**
 * Who reaches a case: the player through the holder account, the external
 * channel through the verified notification address. Nothing else.
 */
export type CaseOwner =
  { kind: 'account'; accountId: string } | { kind: 'address'; email: string };

export interface NewEvidenceFile {
  objectKey: string;
  contentType: EvidenceContentType;
  bytes: number;
  width: number | null;
  height: number | null;
  sha256: Buffer;
}
export type AttachResult =
  'ATTACHED' | 'NOT_FOUND' | 'CLOSED' | 'TOO_MANY' | 'GONE';

const owned = (owner: CaseOwner, first: number) =>
  owner.kind === 'account'
    ? { sql: `s.titular_cuenta_id=$${first}`, value: owner.accountId }
    : { sql: `lower(s.correo_notificaciones)=$${first}`, value: owner.email };

const INFO = `id,tipo_contenido AS "tipoContenido",bytes::int AS bytes,creado_en AS "creadoEn",ancho,alto`;

/**
 * Evidence rows in `archivos` and `adjuntos_privacidad`. SQL and storage are
 * not one transaction, so a file is first registered `PENDIENTE_BORRADO` with
 * a deadline, like an avatar: if the upload or the attachment never happens,
 * the existing purge worker removes it. Attaching turns it `ACTIVO`; from then
 * on the case retention decides, as for every other case attachment.
 */
export class PostgresPrivacyEvidenceRepository {
  /** Read without locks before any upload: refuses early what can never attach. */
  async reachable(
    tx: PoolClient,
    owner: CaseOwner,
    caseId: string,
  ): Promise<'OPEN' | 'NOT_FOUND' | 'CLOSED'> {
    const o = owned(owner, 2);
    const { rows } = await tx.query<{ estado: string }>(
      `SELECT s.estado FROM criterika.solicitudes_privacidad s WHERE s.id=$1 AND ${o.sql}`,
      [caseId, o.value],
    );
    if (!rows[0]) return 'NOT_FOUND';
    return rows[0].estado === 'COMPLETADA' ? 'CLOSED' : 'OPEN';
  }

  async stage(
    tx: PoolClient,
    uploaderAccountId: string | null,
    file: NewEvidenceFile,
    discardAfter: Date,
  ): Promise<MediaInfoView> {
    const { rows } = await tx.query<
      Omit<MediaInfoView, 'creadoEn'> & { creadoEn: Date }
    >(
      `INSERT INTO criterika.archivos
       (clave_objeto,uso,propietario_cuenta_id,tipo_contenido,bytes,ancho,alto,sha256,estado,eliminar_despues_de)
       VALUES ($1,'EVIDENCIA_PRIVACIDAD',$2,$3,$4,$5,$6,$7,'PENDIENTE_BORRADO',$8) RETURNING ${INFO}`,
      [
        file.objectKey,
        uploaderAccountId,
        file.contentType,
        file.bytes,
        file.width,
        file.height,
        file.sha256,
        discardAfter,
      ],
    );
    return { ...rows[0], creadoEn: rows[0].creadoEn.toISOString() };
  }

  /**
   * Locks the staged file until the end of the transaction, so the purge
   * worker cannot reserve it while the object is written. False when the file
   * is no longer staged under this key: it was purged or its wait ran out.
   */
  async lockStaged(
    tx: PoolClient,
    fileId: string,
    objectKey: string,
    at: Date,
  ): Promise<boolean> {
    const { rows } = await tx.query(
      `SELECT id FROM criterika.archivos
       WHERE id=$1 AND clave_objeto=$2 AND uso='EVIDENCIA_PRIVACIDAD'
         AND estado='PENDIENTE_BORRADO' AND reserva_borrado IS NULL
         AND eliminar_despues_de>$3
       FOR UPDATE`,
      [fileId, objectKey, at],
    );
    return rows.length === 1;
  }

  /**
   * Locks the owned case first, so concurrent uploads count the attachments
   * one after the other and a concurrent closing decides first.
   */
  async attach(
    tx: PoolClient,
    owner: CaseOwner,
    caseId: string,
    fileId: string,
    at: Date,
  ): Promise<AttachResult> {
    const o = owned(owner, 2);
    const { rows } = await tx.query<{ estado: string }>(
      `SELECT s.estado FROM criterika.solicitudes_privacidad s WHERE s.id=$1 AND ${o.sql} FOR UPDATE`,
      [caseId, o.value],
    );
    if (!rows[0]) return 'NOT_FOUND';
    if (rows[0].estado === 'COMPLETADA') return 'CLOSED';
    const { rows: count } = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM criterika.adjuntos_privacidad WHERE solicitud_id=$1',
      [caseId],
    );
    if (count[0].n >= MAX_ATTACHMENTS_PER_CASE) return 'TOO_MANY';
    const activated = await tx.query(
      `UPDATE criterika.archivos SET estado='ACTIVO',eliminar_despues_de=NULL
       WHERE id=$1 AND uso='EVIDENCIA_PRIVACIDAD' AND estado='PENDIENTE_BORRADO'
         AND reserva_borrado IS NULL AND eliminar_despues_de>$2`,
      [fileId, at],
    );
    if (activated.rowCount !== 1) return 'GONE';
    await tx.query(
      'INSERT INTO criterika.adjuntos_privacidad(solicitud_id,archivo_id,aportado_en) VALUES($1,$2,$3)',
      [caseId, fileId, at],
    );
    return 'ATTACHED';
  }
}
