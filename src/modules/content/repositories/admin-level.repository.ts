import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import type {
  ActivityContent,
  ActivityCriteria,
} from '../admin-activity-content.js';
import type { ProblemDetailError } from '../../security/admin-write-executor.js';
import type { ContentStatus, LevelType } from '../unit.types.js';

/** AdminLevels.maxItems. */
export const MAX_LEVELS = 100;
const ORDER_CONSTRAINT = 'criterika.uq_niveles_unidad_id_orden';

export interface AdminLevelRecord {
  id: string;
  unidadId: string;
  nombre: string;
  tipo: LevelType;
  orden: number;
  estado: ContentStatus;
  version: bigint;
  terminosIds: string[];
  revisionNumero: number | null;
}

/** What a published revision froze, to tell whether the draft differs. */
export interface PublishedLevel {
  nombre: string;
  terminosIds: string[];
  actividades: {
    actividadId: string;
    posicion: number;
    tipo: string;
    instrucciones: string;
    contenido: unknown;
    criterio: unknown;
  }[];
}

/** A draft activity as it is frozen into a revision. */
export interface RevisionActivity {
  id: string;
  posicion: number;
  tipo: ActivityContent['tipo'];
  instrucciones: string;
  contenido: unknown;
  criterio: ActivityCriteria;
}

interface Row {
  id: string;
  unidadId: string;
  nombre: string;
  tipo: LevelType;
  orden: number;
  estado: ContentStatus;
  version: string;
  terminosIds: string[];
  revisionNumero: number | null;
}

const FIELDS = `n.id,n.unidad_id AS "unidadId",n.nombre_borrador AS nombre,n.tipo,n.orden,n.estado,n.version::text,
  COALESCE((SELECT array_agg(t.termino_id ORDER BY t.termino_id) FROM criterika.nivel_terminos_borrador t WHERE t.nivel_id=n.id),'{}') AS "terminosIds",
  (SELECT r.numero FROM criterika.revisiones_nivel r WHERE r.id=n.revision_publicada_id) AS "revisionNumero"`;

function record(row: Row): AdminLevelRecord {
  if (row.terminosIds.length > 100)
    throw new PersistenceInvariantError('Nivel con demasiados términos.');
  return { ...row, version: BigInt(row.version) };
}

const stateCode = (error: unknown) =>
  (error as { code?: unknown } | null)?.code;

@Injectable()
export class PostgresAdminLevelRepository {
  async get(tx: PoolClient, id: string) {
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.niveles n WHERE n.id=$1`,
      [id],
    );
    return rows[0] ? record(rows[0]) : null;
  }

  /** Levels of a unit in order, with the version of the unit that guards their order. */
  async listByUnit(tx: PoolClient, unitId: string) {
    const unit = await tx.query<{ version: string }>(
      'SELECT version::text FROM criterika.unidades WHERE id=$1',
      [unitId],
    );
    if (!unit.rows[0]) return null;
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.niveles n WHERE n.unidad_id=$1 ORDER BY n.orden,n.id LIMIT ${MAX_LEVELS + 1}`,
      [unitId],
    );
    if (rows.length > MAX_LEVELS)
      throw new PersistenceInvariantError('Unidad con demasiados niveles.');
    return { items: rows.map(record), version: BigInt(unit.rows[0].version) };
  }

  async published(tx: PoolClient, levelIds: readonly string[]) {
    const out = new Map<string, PublishedLevel>();
    if (levelIds.length === 0) return out;
    const revisions = await tx.query<{
      nivelId: string;
      nombre: string;
      terminosIds: string[];
    }>(
      `SELECT n.id AS "nivelId",r.nombre_publicado AS nombre,
         COALESCE((SELECT array_agg(t.termino_id ORDER BY t.termino_id) FROM criterika.revision_terminos t WHERE t.revision_id=r.id),'{}') AS "terminosIds"
         FROM criterika.niveles n JOIN criterika.revisiones_nivel r ON r.id=n.revision_publicada_id
        WHERE n.id=ANY($1::uuid[])`,
      [levelIds],
    );
    for (const r of revisions.rows)
      out.set(r.nivelId, {
        nombre: r.nombre,
        terminosIds: r.terminosIds,
        actividades: [],
      });
    const activities = await tx.query<{
      nivelId: string;
      actividadId: string;
      posicion: number;
      tipo: string;
      instrucciones: string;
      contenido: unknown;
      criterio: unknown;
    }>(
      `SELECT n.id AS "nivelId",ar.actividad_id AS "actividadId",ar.posicion,ar.tipo,ar.instrucciones,ar.contenido,ar.criterio
         FROM criterika.niveles n JOIN criterika.actividades_revision ar ON ar.revision_id=n.revision_publicada_id
        WHERE n.id=ANY($1::uuid[]) ORDER BY ar.posicion`,
      [levelIds],
    );
    for (const a of activities.rows) {
      const { nivelId, ...rest } = a;
      out.get(nivelId)?.actividades.push(rest);
    }
    return out;
  }

  async create(
    tx: PoolClient,
    unitId: string,
    input: { nombre: string; tipo: LevelType },
  ) {
    const { rows } = await tx.query<{ n: number; max: number }>(
      'SELECT count(*)::int AS n,COALESCE(max(orden),0)::int AS max FROM criterika.niveles WHERE unidad_id=$1',
      [unitId],
    );
    if (rows[0].n >= MAX_LEVELS) return { kind: 'full' } as const;
    try {
      const created = await tx.query<{ id: string }>(
        'INSERT INTO criterika.niveles(unidad_id,orden,tipo,nombre_borrador) VALUES($1,$2,$3,$4) RETURNING id',
        [unitId, rows[0].max + 1, input.tipo, input.nombre],
      );
      await this.bumpUnit(tx, unitId);
      return {
        kind: 'saved',
        level: (await this.get(tx, created.rows[0].id))!,
      } as const;
    } catch (error) {
      if (stateCode(error) === '55000') return { kind: 'locked' } as const;
      throw error;
    }
  }

  async bumpUnit(tx: PoolClient, unitId: string) {
    await tx.query(
      'UPDATE criterika.unidades SET version=version+1 WHERE id=$1',
      [unitId],
    );
  }

  /** Terms that exist and are published, out of the requested ones. */
  async publishedTerms(tx: PoolClient, ids: readonly string[]) {
    if (ids.length === 0) return new Set<string>();
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM criterika.terminos WHERE id=ANY($1::uuid[]) AND estado='PUBLICADO' FOR SHARE`,
      [ids],
    );
    return new Set(rows.map((r) => r.id));
  }

  async update(
    tx: PoolClient,
    id: string,
    changes: { nombre?: string; tipo?: LevelType; terminosIds?: string[] },
  ) {
    if (changes.terminosIds) {
      const known = await this.publishedTerms(tx, changes.terminosIds);
      const errors: ProblemDetailError[] = changes.terminosIds
        .filter((t) => !known.has(t))
        .map((t) => ({
          path: `terminosIds/${t}`,
          code: 'TERM_NOT_PUBLISHED',
          message: 'El término debe existir y estar publicado.',
        }));
      if (errors.length > 0) return { kind: 'invalid', errors } as const;
      await tx.query(
        'DELETE FROM criterika.nivel_terminos_borrador WHERE nivel_id=$1 AND NOT (termino_id=ANY($2::uuid[]))',
        [id, changes.terminosIds],
      );
      await tx.query(
        `INSERT INTO criterika.nivel_terminos_borrador(nivel_id,termino_id)
         SELECT $1,t FROM unnest($2::uuid[]) t ON CONFLICT DO NOTHING`,
        [id, changes.terminosIds],
      );
    }
    try {
      await tx.query(
        `UPDATE criterika.niveles SET nombre_borrador=COALESCE($2,nombre_borrador),tipo=COALESCE($3,tipo),version=version+1 WHERE id=$1`,
        [id, changes.nombre ?? null, changes.tipo ?? null],
      );
    } catch (error) {
      if (stateCode(error) === '55000') return { kind: 'locked' } as const;
      throw error;
    }
    return { kind: 'saved', level: (await this.get(tx, id))! } as const;
  }

  /** Whether the level was ever published or has a revision. */
  async everPublished(tx: PoolClient, id: string) {
    const { rows } = await tx.query<{ used: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM criterika.revisiones_nivel WHERE nivel_id=$1) AS used`,
      [id],
    );
    return rows[0].used;
  }

  /** Deletes a draft level that was never published, with its activities and generations. */
  async remove(tx: PoolClient, level: { id: string; unidadId: string }) {
    try {
      await tx.query(
        `UPDATE criterika.actividades SET generacion_aprobada_id=NULL WHERE nivel_id=$1`,
        [level.id],
      );
      await tx.query(
        `DELETE FROM criterika.generaciones_tablero WHERE actividad_id IN (SELECT id FROM criterika.actividades WHERE nivel_id=$1)`,
        [level.id],
      );
      await tx.query('DELETE FROM criterika.actividades WHERE nivel_id=$1', [
        level.id,
      ]);
      await tx.query(
        'DELETE FROM criterika.nivel_terminos_borrador WHERE nivel_id=$1',
        [level.id],
      );
      await tx.query('DELETE FROM criterika.niveles WHERE id=$1', [level.id]);
    } catch (error) {
      const code = stateCode(error);
      if (code === '55000') return { kind: 'locked' } as const;
      if (code === '23503') return { kind: 'in_use' } as const;
      throw error;
    }
    await this.bumpUnit(tx, level.unidadId);
    return { kind: 'deleted' } as const;
  }

  /** Assigns positions in the order given, reusing the existing numbers in ascending order. */
  async reorder(
    tx: PoolClient,
    unitId: string,
    ids: readonly string[],
    positions: readonly number[],
  ) {
    try {
      await tx.query(`SET CONSTRAINTS ${ORDER_CONSTRAINT} DEFERRED`);
      await tx.query(
        `UPDATE criterika.niveles n SET orden=o.pos,version=n.version+1
           FROM unnest($1::uuid[],$2::int[]) AS o(id,pos)
          WHERE n.id=o.id AND n.orden<>o.pos`,
        [ids, positions],
      );
      await tx.query(`SET CONSTRAINTS ${ORDER_CONSTRAINT} IMMEDIATE`);
    } catch (error) {
      if (stateCode(error) === '55000') return { kind: 'locked' } as const;
      throw error;
    }
    await this.bumpUnit(tx, unitId);
    return { kind: 'saved' } as const;
  }

  /** Freezes the draft as a new immutable revision and makes it the published one. */
  async publish(
    tx: PoolClient,
    level: { id: string; nombre: string; terminosIds: readonly string[] },
    activities: readonly RevisionActivity[],
  ) {
    const next = await tx.query<{ numero: number }>(
      'SELECT COALESCE(max(numero),0)::int+1 AS numero FROM criterika.revisiones_nivel WHERE nivel_id=$1',
      [level.id],
    );
    const revision = await tx.query<{ id: string }>(
      `INSERT INTO criterika.revisiones_nivel(nivel_id,numero,nombre_publicado) VALUES($1,$2,$3) RETURNING id`,
      [level.id, next.rows[0].numero, level.nombre],
    );
    const revisionId = revision.rows[0].id;
    for (const a of activities)
      await tx.query(
        `INSERT INTO criterika.actividades_revision(revision_id,actividad_id,nivel_id,posicion,tipo,instrucciones,contenido,criterio)
         VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
        [
          revisionId,
          a.id,
          level.id,
          a.posicion,
          a.tipo,
          a.instrucciones,
          JSON.stringify(a.contenido),
          JSON.stringify(a.criterio),
        ],
      );
    if (level.terminosIds.length > 0)
      await tx.query(
        `INSERT INTO criterika.revision_terminos(revision_id,termino_id) SELECT $1,t FROM unnest($2::uuid[]) t`,
        [revisionId, level.terminosIds],
      );
    await tx.query(
      `UPDATE criterika.niveles SET estado='PUBLICADO',revision_publicada_id=$2,version=version+1 WHERE id=$1`,
      [level.id, revisionId],
    );
    return (await this.get(tx, level.id))!;
  }

  async setStatus(
    tx: PoolClient,
    id: string,
    estado: 'PUBLICADO' | 'DESHABILITADO',
  ) {
    await tx.query(
      'UPDATE criterika.niveles SET estado=$2,version=version+1 WHERE id=$1',
      [id, estado],
    );
    return (await this.get(tx, id))!;
  }
}
