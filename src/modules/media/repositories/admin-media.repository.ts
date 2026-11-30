import type { PoolClient } from 'pg';

export const MEDIA_USES = [
  'CARTA_BASE',
  'EVOLUCION',
  'ILUSTRACION_UNIDAD',
] as const;
export type MediaUse = (typeof MEDIA_USES)[number];

export interface MediaRow {
  id: string;
  tipoContenido: string;
  bytes: number;
  creadoEn: Date;
  ancho: number | null;
  alto: number | null;
}

interface InsertedRow {
  id: string;
  tipo_contenido: string;
  bytes: string;
  creado_en: Date;
  ancho: number | null;
  alto: number | null;
}

export class PostgresAdminMediaRepository {
  /** Registers an already stored, already re-encoded image as active. */
  async insert(
    tx: PoolClient,
    media: {
      objectKey: string;
      uso: MediaUse;
      contentType: string;
      bytes: number;
      width: number;
      height: number;
      sha256: Buffer;
    },
  ): Promise<MediaRow> {
    const { rows } = await tx.query<InsertedRow>(
      `INSERT INTO criterika.archivos(clave_objeto,uso,tipo_contenido,bytes,ancho,alto,sha256,estado)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVO')
       RETURNING id,tipo_contenido,bytes,creado_en,ancho,alto`,
      [
        media.objectKey,
        media.uso,
        media.contentType,
        media.bytes,
        media.width,
        media.height,
        media.sha256,
      ],
    );
    const row = rows[0]!;
    return {
      id: row.id,
      tipoContenido: row.tipo_contenido,
      bytes: Number(row.bytes),
      creadoEn: row.creado_en,
      ancho: row.ancho,
      alto: row.alto,
    };
  }

  /**
   * Locks the file row. A card that references it validates it with FOR SHARE,
   * so the reference check that follows sees every reference committed first,
   * and a card that comes later finds the file no longer active.
   * Only content media of this API qualify: avatars and privacy evidence do
   * not exist for this endpoint.
   */
  async lockDeletable(tx: PoolClient, id: string): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.archivos
       WHERE id=$1 AND uso = ANY($2::text[]) AND estado IN ('REGISTRADO','ACTIVO')
       FOR UPDATE`,
      [id, MEDIA_USES],
    );
    return rowCount === 1;
  }

  async isReferenced(tx: PoolClient, id: string): Promise<boolean> {
    const { rows } = await tx.query<{ used: boolean }>(
      `SELECT (EXISTS(SELECT 1 FROM criterika.cartas c WHERE c.imagen_base_borrador_id=$1 OR c.imagen_base_publicada_id=$1)
         OR EXISTS(SELECT 1 FROM criterika.etapas_carta e WHERE e.imagen_borrador_id=$1 OR e.imagen_publicada_id=$1)
         OR EXISTS(SELECT 1 FROM criterika.cuentas q WHERE q.avatar_archivo_id=$1)
         OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad p WHERE p.archivo_id=$1)) AS used`,
      [id],
    );
    return rows[0]!.used;
  }

  /** The binary is removed by the retention cycle, never inside this transaction. */
  async scheduleDeletion(tx: PoolClient, id: string, at: Date): Promise<void> {
    await tx.query(
      `UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$2
       WHERE id=$1 AND estado IN ('REGISTRADO','ACTIVO')`,
      [id, at],
    );
  }
}
