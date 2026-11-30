import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import {
  readStoredContent,
  readStoredCriteria,
  type ActivityChanges,
  type ActivityInput,
} from '../admin-activity-content.js';
import type {
  AdminActivityRecord,
  GenerationRecord,
} from '../admin-activity.repository.types.js';
import { lockLevel, type LockedLevel } from '../admin-level-lock.js';
import { boardFingerprint, isBoardContent } from '../board-fingerprint.js';

/** AdminLevel.actividadesBorrador.maxItems. */
export const MAX_DRAFT_ACTIVITIES = 100;
const POSITION_CONSTRAINT =
  'criterika.uq_actividades_nivel_id_posicion_borrador';

interface Row {
  id: string;
  nivelId: string;
  posicion: number;
  tipo: string;
  instrucciones: string;
  contenido: unknown;
  criterio: unknown;
  generacionAprobadaId: string | null;
  version: string;
  gId: string | null;
  gTipo: 'SOPA_LETRAS' | 'CRUCIGRAMA' | null;
  gDistribucion: unknown;
  gGeneradaEn: Date | null;
  gHuella: Buffer | null;
}

const SELECT = `SELECT a.id,a.nivel_id AS "nivelId",a.posicion_borrador AS posicion,a.tipo_borrador AS tipo,
  a.instrucciones_borrador AS instrucciones,a.contenido_borrador AS contenido,a.criterio_borrador AS criterio,
  a.generacion_aprobada_id AS "generacionAprobadaId",a.version::text,
  g.id AS "gId",g.tipo AS "gTipo",g.distribucion AS "gDistribucion",g.generada_en AS "gGeneradaEn",g.huella_contenido AS "gHuella"
  FROM criterika.actividades a
  LEFT JOIN LATERAL (
    SELECT g.* FROM criterika.generaciones_tablero g WHERE g.actividad_id=a.id
    ORDER BY (g.id=a.generacion_aprobada_id) DESC,g.generada_en DESC,g.id LIMIT 1
  ) g ON true`;

function record(row: Row): AdminActivityRecord {
  const contenido = readStoredContent(row.contenido);
  const criterio = readStoredCriteria(row.criterio);
  if (!contenido || !criterio || contenido.tipo !== row.tipo)
    throw new PersistenceInvariantError('Actividad con contenido inválido.');
  const generacion: GenerationRecord | null =
    row.gId && row.gTipo && row.gGeneradaEn && row.gHuella
      ? {
          id: row.gId,
          actividadId: row.id,
          tipo: row.gTipo,
          distribucion: row.gDistribucion,
          generadaEn: row.gGeneradaEn,
          aprobada: row.gId === row.generacionAprobadaId,
          huella: row.gHuella,
        }
      : null;
  return {
    id: row.id,
    nivelId: row.nivelId,
    posicion: row.posicion,
    tipo: contenido.tipo,
    instrucciones: row.instrucciones,
    contenido,
    criterio,
    generacionAprobadaId: row.generacionAprobadaId,
    generacion,
    version: BigInt(row.version),
  };
}

export type ActivityLock =
  | { kind: 'not_found' }
  | { kind: 'version_conflict' }
  | { kind: 'locked'; level: LockedLevel; activity: AdminActivityRecord };

@Injectable()
export class PostgresAdminActivityRepository {
  /** Draft activities of several levels, in order, in one query. */
  async forLevels(tx: PoolClient, levelIds: readonly string[]) {
    const byLevel = new Map<string, AdminActivityRecord[]>(
      levelIds.map((id) => [id, []]),
    );
    if (levelIds.length === 0) return byLevel;
    const { rows } = await tx.query<Row>(
      `${SELECT} WHERE a.nivel_id=ANY($1::uuid[]) AND a.en_borrador
       ORDER BY a.nivel_id,a.posicion_borrador`,
      [levelIds],
    );
    for (const row of rows) byLevel.get(row.nivelId)?.push(record(row));
    return byLevel;
  }

  async get(tx: PoolClient, id: string) {
    const { rows } = await tx.query<Row>(
      `${SELECT} WHERE a.id=$1 AND a.en_borrador`,
      [id],
    );
    return rows[0] ? record(rows[0]) : null;
  }

  /** Locks unit, level and activity in that order and compares the activity version. */
  async lock(
    tx: PoolClient,
    id: string,
    version: bigint,
  ): Promise<ActivityLock> {
    const owner = await tx.query<{ nivelId: string }>(
      'SELECT nivel_id AS "nivelId" FROM criterika.actividades WHERE id=$1',
      [id],
    );
    if (!owner.rows[0]) return { kind: 'not_found' };
    const level = await lockLevel(tx, owner.rows[0].nivelId, null);
    if (level.kind !== 'locked') return { kind: 'not_found' };
    await tx.query(
      'SELECT 1 FROM criterika.actividades WHERE id=$1 FOR UPDATE',
      [id],
    );
    const activity = await this.get(tx, id);
    if (!activity) return { kind: 'not_found' };
    return activity.version === version
      ? { kind: 'locked', level: level.level, activity }
      : { kind: 'version_conflict' };
  }

  async bumpLevel(tx: PoolClient, levelId: string) {
    await tx.query(
      'UPDATE criterika.niveles SET version=version+1 WHERE id=$1',
      [levelId],
    );
  }

  async create(tx: PoolClient, levelId: string, input: ActivityInput) {
    const { rows } = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM criterika.actividades WHERE nivel_id=$1 AND en_borrador',
      [levelId],
    );
    if (rows[0].n >= MAX_DRAFT_ACTIVITIES) return { kind: 'full' } as const;
    const created = await tx.query<{ id: string }>(
      `INSERT INTO criterika.actividades(nivel_id,posicion_borrador,tipo_borrador,instrucciones_borrador,contenido_borrador,criterio_borrador)
       VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb) RETURNING id`,
      [
        levelId,
        rows[0].n + 1,
        input.contenido.tipo,
        input.instrucciones,
        JSON.stringify(input.contenido),
        JSON.stringify(input.criterio),
      ],
    );
    await this.bumpLevel(tx, levelId);
    return {
      kind: 'saved',
      activity: (await this.get(tx, created.rows[0].id))!,
    } as const;
  }

  /** Replaces the given fields. A change that moves words invalidates the approved board. */
  async update(
    tx: PoolClient,
    current: AdminActivityRecord,
    changes: ActivityChanges,
  ) {
    const next = changes.contenido ?? current.contenido;
    const boardChanged =
      isBoardContent(current.contenido) &&
      (!isBoardContent(next) ||
        !boardFingerprint(current.contenido).equals(boardFingerprint(next)));
    const typeChanged = next.tipo !== current.tipo;
    if (boardChanged || typeChanged)
      await tx.query(
        'UPDATE criterika.actividades SET generacion_aprobada_id=NULL WHERE id=$1',
        [current.id],
      );
    await tx.query(
      `UPDATE criterika.actividades SET instrucciones_borrador=$2,tipo_borrador=$3,
         contenido_borrador=$4::jsonb,criterio_borrador=$5::jsonb,version=version+1 WHERE id=$1`,
      [
        current.id,
        changes.instrucciones ?? current.instrucciones,
        next.tipo,
        JSON.stringify(next),
        JSON.stringify(changes.criterio ?? current.criterio),
      ],
    );
    await this.bumpLevel(tx, current.nivelId);
    return (await this.get(tx, current.id))!;
  }

  /** Removes the activity from the draft and closes the gap it leaves. */
  async retire(tx: PoolClient, current: AdminActivityRecord) {
    await tx.query(
      `UPDATE criterika.actividades SET en_borrador=false,posicion_borrador=NULL,version=version+1 WHERE id=$1`,
      [current.id],
    );
    const rest = await tx.query<{ id: string }>(
      `SELECT id FROM criterika.actividades WHERE nivel_id=$1 AND en_borrador ORDER BY posicion_borrador,id`,
      [current.nivelId],
    );
    await this.place(
      tx,
      rest.rows.map((r) => r.id),
    );
    await this.bumpLevel(tx, current.nivelId);
  }

  /** Assigns positions 1..n in the given order, touching only what moves. */
  async place(tx: PoolClient, ids: readonly string[]) {
    if (ids.length === 0) return;
    await tx.query(`SET CONSTRAINTS ${POSITION_CONSTRAINT} DEFERRED`);
    await tx.query(
      `UPDATE criterika.actividades a SET posicion_borrador=o.pos,version=a.version+1
         FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id,pos)
        WHERE a.id=o.id AND a.posicion_borrador IS DISTINCT FROM o.pos`,
      [ids],
    );
    await tx.query(`SET CONSTRAINTS ${POSITION_CONSTRAINT} IMMEDIATE`);
  }

  async reorder(tx: PoolClient, levelId: string, ids: readonly string[]) {
    await this.place(tx, ids);
    await this.bumpLevel(tx, levelId);
  }

  async insertGeneration(
    tx: PoolClient,
    activityId: string,
    version: bigint,
    board: { tipo: string; distribucion: unknown },
    fingerprint: Buffer,
  ) {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO criterika.generaciones_tablero(actividad_id,version_contenido,tipo,distribucion,huella_contenido)
       VALUES($1,$2,$3,$4::jsonb,$5) RETURNING id`,
      [
        activityId,
        version.toString(),
        board.tipo,
        JSON.stringify(board.distribucion),
        fingerprint,
      ],
    );
    // A new candidate replaces the approval: the layout to publish must be reviewed again.
    await tx.query(
      'UPDATE criterika.actividades SET generacion_aprobada_id=NULL,version=version+1 WHERE id=$1',
      [activityId],
    );
    return rows[0].id;
  }

  async approve(tx: PoolClient, activityId: string, generationId: string) {
    await tx.query(
      'UPDATE criterika.generaciones_tablero SET aprobada_en=transaction_timestamp() WHERE id=$1',
      [generationId],
    );
    await tx.query(
      `UPDATE criterika.actividades SET generacion_aprobada_id=$2,version=version+1 WHERE id=$1`,
      [activityId, generationId],
    );
  }

  /** A generation of this activity, with its stored fingerprint. */
  async generation(tx: PoolClient, activityId: string, id: string) {
    const { rows } = await tx.query<{ huella: Buffer }>(
      'SELECT huella_contenido AS huella FROM criterika.generaciones_tablero WHERE id=$1 AND actividad_id=$2',
      [id, activityId],
    );
    return rows[0] ?? null;
  }
}
