import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../../database/administrative-read.js';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import type { ContentStatus } from '../unit.types.js';

export interface AdminCardStage {
  numero: 1 | 2 | 3;
  imagen: string | null;
  imagenPublicada: string | null;
  habilitada: boolean;
}

export interface AdminCardRecord {
  id: string;
  unidadId: string;
  nombre: string;
  descripcion: string;
  estado: ContentStatus;
  imagenBase: string | null;
  publicado: {
    nombre: string | null;
    descripcion: string | null;
    imagenBase: string | null;
  };
  etapas: AdminCardStage[];
  version: bigint;
}

export interface MediaFact {
  uso: string;
  estado: string;
  tipo: string;
}

interface Row {
  id: string;
  unidadId: string;
  nombre: string;
  descripcion: string;
  estado: ContentStatus;
  imagenBase: string | null;
  nombrePublicado: string | null;
  descripcionPublicada: string | null;
  imagenBasePublicada: string | null;
  version: string;
}

const FIELDS = `c.id,c.unidad_id AS "unidadId",c.nombre_borrador AS nombre,c.descripcion_borrador AS descripcion,c.estado,
  c.imagen_base_borrador_id AS "imagenBase",c.nombre_publicado AS "nombrePublicado",
  c.descripcion_publicada AS "descripcionPublicada",c.imagen_base_publicada_id AS "imagenBasePublicada",c.version::text`;

const stateCode = (error: unknown) =>
  (error as { code?: unknown } | null)?.code;

export type CardLock =
  | { kind: 'not_found' }
  | { kind: 'version_conflict' }
  | { kind: 'locked'; card: AdminCardRecord; unitFixed: boolean };

@Injectable()
export class PostgresAdminCardRepository {
  private async load(tx: PoolClient, row: Row): Promise<AdminCardRecord> {
    const stages = await tx.query<{
      numero: 1 | 2 | 3;
      imagen: string | null;
      imagenPublicada: string | null;
      habilitada: boolean;
    }>(
      `SELECT numero,imagen_borrador_id AS imagen,imagen_publicada_id AS "imagenPublicada",habilitada
         FROM criterika.etapas_carta WHERE carta_id=$1 ORDER BY numero`,
      [row.id],
    );
    if (stages.rows.map((s) => s.numero).join() !== '1,2,3')
      throw new PersistenceInvariantError('Carta sin sus tres etapas.');
    return {
      id: row.id,
      unidadId: row.unidadId,
      nombre: row.nombre,
      descripcion: row.descripcion,
      estado: row.estado,
      imagenBase: row.imagenBase,
      publicado: {
        nombre: row.nombrePublicado,
        descripcion: row.descripcionPublicada,
        imagenBase: row.imagenBasePublicada,
      },
      etapas: stages.rows,
      version: BigInt(row.version),
    };
  }

  async get(tx: PoolClient, id: string) {
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.cartas c WHERE c.id=$1`,
      [id],
    );
    return rows[0] ? this.load(tx, rows[0]) : null;
  }

  async byUnit(tx: PoolClient, unitId: string) {
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.cartas c WHERE c.unidad_id=$1`,
      [unitId],
    );
    return rows[0] ? this.load(tx, rows[0]) : null;
  }

  async unitExists(tx: PoolClient, unitId: string) {
    const { rowCount } = await tx.query(
      'SELECT 1 FROM criterika.unidades WHERE id=$1',
      [unitId],
    );
    return rowCount === 1;
  }

  /**
   * Locks the unit and then the card, the order every unit flow uses, and
   * compares the card version (null skips the comparison).
   */
  async lock(
    tx: PoolClient,
    cardId: string,
    version: bigint | null,
  ): Promise<CardLock> {
    await requireAdministrativeRead(tx);
    const owner = await tx.query<{ unidadId: string }>(
      'SELECT unidad_id AS "unidadId" FROM criterika.cartas WHERE id=$1',
      [cardId],
    );
    const unitId = owner.rows[0]?.unidadId;
    if (!unitId) return { kind: 'not_found' };
    const unit = await tx.query<{ fijada: boolean }>(
      'SELECT estructura_fijada AS fijada FROM criterika.unidades WHERE id=$1 FOR UPDATE',
      [unitId],
    );
    if (!unit.rows[0]) return { kind: 'not_found' };
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.cartas c WHERE c.id=$1 FOR UPDATE`,
      [cardId],
    );
    if (!rows[0]) return { kind: 'not_found' };
    const card = await this.load(tx, rows[0]);
    return version !== null && card.version !== version
      ? { kind: 'version_conflict' }
      : { kind: 'locked', card, unitFixed: unit.rows[0].fijada };
  }

  /** The card of a unit that is already locked, locked itself. */
  async lockOfUnit(tx: PoolClient, unitId: string) {
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.cartas c WHERE c.unidad_id=$1 FOR UPDATE`,
      [unitId],
    );
    return rows[0] ? this.load(tx, rows[0]) : null;
  }

  /** Facts about the given files; they stay locked so none is retired meanwhile. */
  async media(tx: PoolClient, ids: readonly string[]) {
    const out = new Map<string, MediaFact>();
    if (ids.length === 0) return out;
    const { rows } = await tx.query<{
      id: string;
      uso: string;
      estado: string;
      tipo: string;
    }>(
      `SELECT id,uso,estado,tipo_contenido AS tipo FROM criterika.archivos
        WHERE id=ANY($1::uuid[]) FOR SHARE`,
      [ids],
    );
    for (const r of rows)
      out.set(r.id, { uso: r.uso, estado: r.estado, tipo: r.tipo });
    return out;
  }

  async create(
    tx: PoolClient,
    unitId: string,
    fields: {
      nombre: string;
      descripcion: string;
      imagenBase: string | null;
      etapas: ReadonlyMap<number, string>;
    },
  ) {
    try {
      const created = await tx.query<{ id: string }>(
        `INSERT INTO criterika.cartas(unidad_id,nombre_borrador,descripcion_borrador,imagen_base_borrador_id)
         VALUES($1,$2,$3,$4) RETURNING id`,
        [unitId, fields.nombre, fields.descripcion, fields.imagenBase],
      );
      const id = created.rows[0]!.id;
      for (const numero of [1, 2, 3])
        await tx.query(
          'INSERT INTO criterika.etapas_carta(carta_id,numero,imagen_borrador_id) VALUES($1,$2,$3)',
          [id, numero, fields.etapas.get(numero) ?? null],
        );
      return { kind: 'saved', card: (await this.get(tx, id))! } as const;
    } catch (error) {
      if (stateCode(error) === '55000') return { kind: 'locked' } as const;
      throw error;
    }
  }

  async saveDraft(
    tx: PoolClient,
    id: string,
    fields: {
      nombre: string;
      descripcion: string;
      imagenBase: string | null;
      etapas: ReadonlyMap<number, string | null>;
    },
  ) {
    await tx.query(
      `UPDATE criterika.cartas SET nombre_borrador=$2,descripcion_borrador=$3,
              imagen_base_borrador_id=$4,version=version+1 WHERE id=$1`,
      [id, fields.nombre, fields.descripcion, fields.imagenBase],
    );
    for (const [numero, imagen] of fields.etapas)
      await tx.query(
        'UPDATE criterika.etapas_carta SET imagen_borrador_id=$3 WHERE carta_id=$1 AND numero=$2',
        [id, numero, imagen],
      );
    return (await this.get(tx, id))!;
  }

  /** The draft becomes what players see; the card changes version once. */
  async publish(tx: PoolClient, id: string) {
    await tx.query(
      `UPDATE criterika.cartas SET nombre_publicado=nombre_borrador,descripcion_publicada=descripcion_borrador,
              imagen_base_publicada_id=imagen_base_borrador_id,estado='PUBLICADO',version=version+1 WHERE id=$1`,
      [id],
    );
    await tx.query(
      'UPDATE criterika.etapas_carta SET imagen_publicada_id=imagen_borrador_id WHERE carta_id=$1',
      [id],
    );
    return (await this.get(tx, id))!;
  }

  async setStatus(tx: PoolClient, id: string, estado: ContentStatus) {
    await tx.query(
      'UPDATE criterika.cartas SET estado=$2,version=version+1 WHERE id=$1',
      [id, estado],
    );
    return (await this.get(tx, id))!;
  }

  async setStage(tx: PoolClient, id: string, stage: number, enabled: boolean) {
    await tx.query(
      'UPDATE criterika.etapas_carta SET habilitada=$3 WHERE carta_id=$1 AND numero=$2',
      [id, stage, enabled],
    );
    await tx.query(
      'UPDATE criterika.cartas SET version=version+1 WHERE id=$1',
      [id],
    );
    return (await this.get(tx, id))!;
  }

  async bumpUnit(tx: PoolClient, unitId: string) {
    await tx.query(
      'UPDATE criterika.unidades SET version=version+1 WHERE id=$1',
      [unitId],
    );
  }
}
