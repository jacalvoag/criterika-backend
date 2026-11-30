import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../../database/administrative-read.js';
import { boundedLimit } from '../../../database/persistence-checks.js';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import type { ReorderResult } from '../reorder.types.js';
import type { ContentStatus, UnitCard, UnitLevel } from '../unit.types.js';

/** Largest catalog of units in v1 (OrderedIds.maxItems). */
export const MAX_UNITS = 100;
/** Grace period before the storage worker deletes an orphaned medium. */
export const ORPHAN_MEDIA_GRACE_MS = 24 * 3_600_000;

export interface AdminUnitRecord {
  id: string;
  nombre: string;
  descripcion: string;
  orden: number;
  estado: ContentStatus;
  estructuraFijada: boolean;
  version: bigint;
  cartaId: string | null;
  nivelesIds: string[];
}

/** What the publication rules and the warnings need about one unit. */
export interface UnitFacts {
  levels: UnitLevel[];
  card: UnitCard | null;
}

interface Row {
  id: string;
  nombre: string;
  descripcion: string;
  orden: number;
  estado: ContentStatus;
  estructuraFijada: boolean;
  version: string;
  cartaId: string | null;
  nivelesIds: string[];
}

const FIELDS = `u.id,u.nombre,u.descripcion,u.orden,u.estado,u.estructura_fijada AS "estructuraFijada",u.version::text,
  (SELECT c.id FROM criterika.cartas c WHERE c.unidad_id=u.id) AS "cartaId",
  COALESCE((SELECT array_agg(n.id ORDER BY n.orden,n.id) FROM criterika.niveles n WHERE n.unidad_id=u.id),'{}') AS "nivelesIds"`;

function record(row: Row): AdminUnitRecord {
  if (row.nivelesIds.length > MAX_UNITS)
    throw new PersistenceInvariantError('Unidad con demasiados niveles.');
  return { ...row, version: BigInt(row.version) };
}

/**
 * Validator of the catalog for reordering. The schema stores no catalog
 * counter, so it is derived: the first 48 bits of the SHA-256 of every
 * unit's id, position and structure lock, plus one. It changes whenever a
 * unit is added, removed, moved or fixed, never when a name is edited, and it
 * always fits a JSON number. Computed inside the same locked transaction as
 * the change it guards.
 */
const CATALOG_VERSION = `SELECT ((('x'||encode(substring(sha256(convert_to(COALESCE(string_agg(id::text||':'||orden::text||':'||estructura_fijada::text,',' ORDER BY orden,id),''),'UTF8')) from 1 for 6),'hex'))::bit(48)::bigint)+1)::text AS v FROM criterika.unidades`;

/** Serializes the catalog changes that depend on the whole set: create and reorder. */
const CATALOG_LOCK = `SELECT pg_advisory_xact_lock(hashtext('criterika:catalogo-unidades'))`;

export type UnitLock =
  | { kind: 'not_found' }
  | { kind: 'version_conflict' }
  | { kind: 'locked'; unit: AdminUnitRecord };

@Injectable()
export class PostgresAdminUnitRepository {
  async catalogVersion(tx: PoolClient): Promise<bigint> {
    const { rows } = await tx.query<{ v: string }>(CATALOG_VERSION);
    return BigInt(rows[0].v);
  }

  async get(tx: PoolClient, id: string): Promise<AdminUnitRecord | null> {
    await requireAdministrativeRead(tx);
    return this.load(tx, id);
  }

  private async load(tx: PoolClient, id: string) {
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.unidades u WHERE u.id=$1`,
      [id],
    );
    return rows[0] ? record(rows[0]) : null;
  }

  /** The page ordered by position, from the unit after `after`, plus the catalog validator. */
  async list(tx: PoolClient, limit: number, after?: { unitId: string }) {
    await requireAdministrativeRead(tx);
    boundedLimit(limit);
    if (after) {
      const anchor = await tx.query(
        'SELECT 1 FROM criterika.unidades WHERE id=$1',
        [after.unitId],
      );
      if (!anchor.rowCount)
        throw new PersistenceInvariantError('Posición de unidades inválida.');
    }
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.unidades u
       WHERE $1::uuid IS NULL OR (u.orden,u.id)>(SELECT a.orden,a.id FROM criterika.unidades a WHERE a.id=$1::uuid)
       ORDER BY u.orden,u.id LIMIT $2`,
      [after?.unitId ?? null, limit + 1],
    );
    const items = rows.slice(0, limit).map(record);
    return {
      items,
      nextPosition:
        rows.length > limit ? { unitId: items[items.length - 1].id } : null,
      catalogVersion: await this.catalogVersion(tx),
    };
  }

  /** Every unit in order (at most 100), the answer of a reorder. */
  async listAll(tx: PoolClient) {
    const { rows } = await tx.query<Row>(
      `SELECT ${FIELDS} FROM criterika.unidades u ORDER BY u.orden,u.id LIMIT ${MAX_UNITS + 1}`,
    );
    if (rows.length > MAX_UNITS)
      throw new PersistenceInvariantError('Catálogo de unidades excedido.');
    return {
      items: rows.map(record),
      catalogVersion: await this.catalogVersion(tx),
    };
  }

  /** Levels and cards of several units in two queries, for publication rules and warnings. */
  async facts(
    tx: PoolClient,
    unitIds: readonly string[],
  ): Promise<{
    byUnit: Map<string, UnitFacts>;
    lastPublishedOrder: number | null;
  }> {
    const byUnit = new Map<string, UnitFacts>(
      unitIds.map((id) => [id, { levels: [], card: null }]),
    );
    if (unitIds.length > 0) {
      const levels = await tx.query<UnitLevel & { unidadId: string }>(
        `SELECT unidad_id AS "unidadId",id,orden,tipo,estado FROM criterika.niveles
         WHERE unidad_id=ANY($1::uuid[]) ORDER BY orden,id`,
        [unitIds],
      );
      for (const { unidadId, ...level } of levels.rows)
        byUnit.get(unidadId)?.levels.push(level);
      const cards = await tx.query<UnitCard>(
        `SELECT id,unidad_id AS "unidadId",estado FROM criterika.cartas WHERE unidad_id=ANY($1::uuid[])`,
        [unitIds],
      );
      for (const card of cards.rows)
        if (byUnit.has(card.unidadId)) byUnit.get(card.unidadId)!.card = card;
    }
    const last = await tx.query<{ orden: number | null }>(
      "SELECT max(orden) AS orden FROM criterika.unidades WHERE estado='PUBLICADO'",
    );
    return { byUnit, lastPublishedOrder: last.rows[0].orden };
  }

  async create(tx: PoolClient, input: { nombre: string; descripcion: string }) {
    await requireAdministrativeRead(tx);
    await tx.query(CATALOG_LOCK);
    const { rows } = await tx.query<{ n: number; max: number }>(
      'SELECT count(*)::int AS n,COALESCE(max(orden),0)::int AS max FROM criterika.unidades',
    );
    if (rows[0].n >= MAX_UNITS) return { kind: 'catalog_full' } as const;
    const created = await tx.query<{ id: string }>(
      'INSERT INTO criterika.unidades(nombre,descripcion,orden) VALUES($1,$2,$3) RETURNING id',
      [input.nombre, input.descripcion, rows[0].max + 1],
    );
    return {
      kind: 'saved',
      unit: (await this.load(tx, created.rows[0].id))!,
    } as const;
  }

  /** Locks the unit and compares its version; the lock waits for a concurrent writer. */
  async lock(tx: PoolClient, id: string, version: bigint): Promise<UnitLock> {
    await requireAdministrativeRead(tx);
    const found = await tx.query(
      'SELECT id FROM criterika.unidades WHERE id=$1 FOR UPDATE',
      [id],
    );
    if (!found.rowCount) return { kind: 'not_found' };
    const unit = (await this.load(tx, id))!;
    return unit.version === version
      ? { kind: 'locked', unit }
      : { kind: 'version_conflict' };
  }

  async update(
    tx: PoolClient,
    id: string,
    version: bigint,
    fields: { nombre?: string; descripcion?: string },
  ) {
    const current = await this.lock(tx, id, version);
    if (current.kind !== 'locked') return current;
    await tx.query(
      `UPDATE criterika.unidades SET nombre=COALESCE($2,nombre),descripcion=COALESCE($3,descripcion),version=version+1 WHERE id=$1`,
      [id, fields.nombre ?? null, fields.descripcion ?? null],
    );
    return { kind: 'saved', unit: (await this.load(tx, id))! } as const;
  }

  /**
   * Locks the unit, its levels and its card (shared) so nothing that the
   * publication rules read can change before this transaction ends.
   */
  async lockForTransition(tx: PoolClient, id: string, version: bigint) {
    const current = await this.lock(tx, id, version);
    if (current.kind !== 'locked') return current;
    await tx.query(
      'SELECT id FROM criterika.niveles WHERE unidad_id=$1 ORDER BY id FOR SHARE',
      [id],
    );
    await tx.query(
      'SELECT id FROM criterika.cartas WHERE unidad_id=$1 FOR SHARE',
      [id],
    );
    return current;
  }

  async setStatus(
    tx: PoolClient,
    id: string,
    estado: Exclude<ContentStatus, 'BORRADOR'>,
  ) {
    await tx.query(
      'UPDATE criterika.unidades SET estado=$2,version=version+1 WHERE id=$1',
      [id, estado],
    );
    return (await this.load(tx, id))!;
  }

  async factsOf(tx: PoolClient, id: string) {
    const { byUnit } = await this.facts(tx, [id]);
    return byUnit.get(id)!;
  }

  /**
   * Deletes a draft unit that was never published or used, with its draft
   * levels, activities, term links and card, and schedules the media only
   * those drafts used for the storage worker. Nothing is deleted when any
   * part of the unit was published or used.
   */
  async remove(tx: PoolClient, id: string, version: bigint, at: Date) {
    const current = await this.lock(tx, id, version);
    if (current.kind !== 'locked') return current;
    if (current.unit.estado !== 'BORRADOR' || current.unit.estructuraFijada)
      return { kind: 'state_conflict' } as const;
    const used = await tx.query<{ used: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM criterika.niveles n WHERE n.unidad_id=$1
          AND (n.estado<>'BORRADOR' OR n.revision_publicada_id IS NOT NULL
               OR EXISTS(SELECT 1 FROM criterika.revisiones_nivel r WHERE r.nivel_id=n.id)))
        OR EXISTS(SELECT 1 FROM criterika.cartas c WHERE c.unidad_id=$1
          AND (c.estado<>'BORRADOR' OR c.nombre_publicado IS NOT NULL
               OR EXISTS(SELECT 1 FROM criterika.cartas_obtenidas o WHERE o.carta_id=c.id)
               OR EXISTS(SELECT 1 FROM criterika.intentos_nivel i WHERE i.carta_prevista_id=c.id))) AS used`,
      [id],
    );
    if (used.rows[0].used) return { kind: 'state_conflict' } as const;
    const media = await tx.query<{ id: string }>(
      `SELECT DISTINCT m.id FROM criterika.cartas c
       CROSS JOIN LATERAL (VALUES (c.imagen_base_borrador_id)) AS m(id)
       WHERE c.unidad_id=$1 AND m.id IS NOT NULL
       UNION
       SELECT e.imagen_borrador_id FROM criterika.etapas_carta e
       JOIN criterika.cartas c ON c.id=e.carta_id
       WHERE c.unidad_id=$1 AND e.imagen_borrador_id IS NOT NULL`,
      [id],
    );
    try {
      // The approved generation is referenced with ON DELETE RESTRICT, so the
      // reference goes first; the unit is an unpublished, unused draft here.
      await tx.query(
        `UPDATE criterika.actividades SET generacion_aprobada_id=NULL
          WHERE generacion_aprobada_id IS NOT NULL AND nivel_id IN
            (SELECT id FROM criterika.niveles WHERE unidad_id=$1)`,
        [id],
      );
      await tx.query(
        `DELETE FROM criterika.generaciones_tablero WHERE actividad_id IN
          (SELECT a.id FROM criterika.actividades a JOIN criterika.niveles n ON n.id=a.nivel_id WHERE n.unidad_id=$1)`,
        [id],
      );
      await tx.query(
        'DELETE FROM criterika.actividades WHERE nivel_id IN (SELECT id FROM criterika.niveles WHERE unidad_id=$1)',
        [id],
      );
      await tx.query(
        'DELETE FROM criterika.nivel_terminos_borrador WHERE nivel_id IN (SELECT id FROM criterika.niveles WHERE unidad_id=$1)',
        [id],
      );
      await tx.query('DELETE FROM criterika.niveles WHERE unidad_id=$1', [id]);
      await tx.query(
        'DELETE FROM criterika.etapas_carta WHERE carta_id IN (SELECT id FROM criterika.cartas WHERE unidad_id=$1)',
        [id],
      );
      await tx.query('DELETE FROM criterika.cartas WHERE unidad_id=$1', [id]);
      await tx.query('DELETE FROM criterika.unidades WHERE id=$1', [id]);
    } catch (error) {
      // A protection trigger or a reference the checks above could not see.
      const code = (error as { code?: unknown } | null)?.code;
      if (code === '23503' || code === '23001' || code === '55000')
        return { kind: 'state_conflict' } as const;
      throw error;
    }
    await this.scheduleOrphanMedia(
      tx,
      media.rows.map((m) => m.id),
      at,
    );
    return { kind: 'deleted' } as const;
  }

  /** Marks for deletion the media that nothing references anymore. */
  private async scheduleOrphanMedia(
    tx: PoolClient,
    ids: readonly string[],
    at: Date,
  ) {
    if (ids.length === 0) return;
    await tx.query(
      `UPDATE criterika.archivos a SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$2
       WHERE a.id=ANY($1::uuid[]) AND a.estado IN ('REGISTRADO','ACTIVO')
         AND NOT EXISTS(SELECT 1 FROM criterika.cartas c WHERE c.imagen_base_borrador_id=a.id OR c.imagen_base_publicada_id=a.id)
         AND NOT EXISTS(SELECT 1 FROM criterika.etapas_carta e WHERE e.imagen_borrador_id=a.id OR e.imagen_publicada_id=a.id)
         AND NOT EXISTS(SELECT 1 FROM criterika.cuentas q WHERE q.avatar_archivo_id=a.id)
         AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad p WHERE p.archivo_id=a.id)`,
      [ids, new Date(at.getTime() + ORPHAN_MEDIA_GRACE_MS)],
    );
  }

  /**
   * Atomic reorder under the catalog lock. `expected` is the validator the
   * administrator read; `validate` applies the rules about the used segment.
   * The new order reuses the existing position numbers in ascending order, so
   * the units of the used segment keep theirs and gaps left by deletions stay.
   */
  async reorder(
    tx: PoolClient,
    expected: bigint,
    ids: readonly string[],
    validate: (
      current: readonly { id: string; estructuraFijada: boolean }[],
    ) => ReorderResult,
  ) {
    await requireAdministrativeRead(tx);
    await tx.query(CATALOG_LOCK);
    const current = await tx.query<{
      id: string;
      orden: number;
      estructuraFijada: boolean;
    }>(
      `SELECT id,orden,estructura_fijada AS "estructuraFijada" FROM criterika.unidades ORDER BY orden,id FOR UPDATE`,
    );
    if ((await this.catalogVersion(tx)) !== expected)
      return { kind: 'version_conflict' } as const;
    const verdict = validate(current.rows);
    if (!verdict.ok)
      return verdict.code === 'STRUCTURE_LOCKED'
        ? ({ kind: 'structure_locked' } as const)
        : ({ kind: 'invalid', violations: verdict.violations } as const);
    const positions = current.rows.map((r) => r.orden);
    const previous = new Map(current.rows.map((r) => [r.id, r.orden]));
    await tx.query('SET CONSTRAINTS criterika.uq_unidades_orden DEFERRED');
    for (const [index, id] of ids.entries()) {
      if (previous.get(id) === positions[index]) continue;
      await tx.query(
        'UPDATE criterika.unidades SET orden=$2,version=version+1 WHERE id=$1',
        [id, positions[index]],
      );
    }
    await tx.query('SET CONSTRAINTS criterika.uq_unidades_orden IMMEDIATE');
    return { kind: 'saved', ...(await this.listAll(tx)) } as const;
  }
}
