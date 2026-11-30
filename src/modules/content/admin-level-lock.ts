import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../database/administrative-read.js';
import type { ContentStatus, LevelType } from './unit.types.js';

export interface LockedLevel {
  id: string;
  unidadId: string;
  orden: number;
  tipo: LevelType;
  estado: ContentStatus;
  nombre: string;
  version: bigint;
  revisionPublicadaId: string | null;
  unitStatus: ContentStatus;
  unitVersion: bigint;
  unitFixed: boolean;
}

export type LevelLock =
  | { kind: 'not_found' }
  | { kind: 'version_conflict' }
  | { kind: 'locked'; level: LockedLevel };

/**
 * Locks, in this order, the unit and then the level, and compares the level
 * version. The structure trigger takes the unit row whenever a level changes,
 * so every writer of levels and of their activities takes the unit first: the
 * unit-publication flow does the same, which keeps the order consistent.
 */
export async function lockLevel(
  tx: PoolClient,
  levelId: string,
  version: bigint | null,
): Promise<LevelLock> {
  await requireAdministrativeRead(tx);
  const owner = await tx.query<{ unidadId: string }>(
    'SELECT unidad_id AS "unidadId" FROM criterika.niveles WHERE id=$1',
    [levelId],
  );
  const unitId = owner.rows[0]?.unidadId;
  if (!unitId) return { kind: 'not_found' };
  const unit = await tx.query(
    'SELECT 1 FROM criterika.unidades WHERE id=$1 FOR UPDATE',
    [unitId],
  );
  if (!unit.rowCount) return { kind: 'not_found' };
  const { rows } = await tx.query<{
    id: string;
    unidadId: string;
    orden: number;
    tipo: LevelType;
    estado: ContentStatus;
    nombre: string;
    version: string;
    revisionPublicadaId: string | null;
    unitStatus: ContentStatus;
    unitVersion: string;
    unitFixed: boolean;
  }>(
    `SELECT n.id,n.unidad_id AS "unidadId",n.orden,n.tipo,n.estado,n.nombre_borrador AS nombre,n.version::text,
            n.revision_publicada_id AS "revisionPublicadaId",
            u.estado AS "unitStatus",u.version::text AS "unitVersion",u.estructura_fijada AS "unitFixed"
       FROM criterika.niveles n JOIN criterika.unidades u ON u.id=n.unidad_id
      WHERE n.id=$1 FOR UPDATE OF n`,
    [levelId],
  );
  const row = rows[0];
  if (!row) return { kind: 'not_found' };
  const level: LockedLevel = {
    ...row,
    version: BigInt(row.version),
    unitVersion: BigInt(row.unitVersion),
  };
  return version !== null && level.version !== version
    ? { kind: 'version_conflict' }
    : { kind: 'locked', level };
}

/** Locks a unit and compares the unit version, for operations whose If-Match is the unit's. */
export async function lockUnitForLevels(
  tx: PoolClient,
  unitId: string,
  version: bigint,
) {
  await requireAdministrativeRead(tx);
  const { rows } = await tx.query<{
    estado: ContentStatus;
    version: string;
    fijada: boolean;
  }>(
    `SELECT estado,version::text,estructura_fijada AS fijada
       FROM criterika.unidades WHERE id=$1 FOR UPDATE`,
    [unitId],
  );
  const unit = rows[0];
  if (!unit) return { kind: 'not_found' } as const;
  if (BigInt(unit.version) !== version)
    return { kind: 'version_conflict' } as const;
  return {
    kind: 'locked',
    estado: unit.estado,
    fijada: unit.fijada,
  } as const;
}
