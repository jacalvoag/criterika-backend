import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { buildLearningPath } from './learning-path.js';
import type {
  LevelSummary,
  PathUnitInput,
  UnitSummary,
} from './learning-path.types.js';
import { LearningPathCursorProtection } from './learning-path-cursor.js';
import { parseLearningPathQuery } from './learning-path-query.js';

const MAX_LEVELS_PER_UNIT = 100;

export interface LearningPathPage {
  items: UnitSummary[];
  nextCursor: string | null;
}
export type GetLearningPathResult =
  | { kind: 'page'; page: LearningPathPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };

/** The contract limits characters (code points), not UTF-16 units. */
const filled = (value: unknown, max: number): value is string => {
  if (typeof value !== 'string' || value.length === 0) return false;
  // A string cannot have more code points than UTF-16 units: skip the copy when it cannot matter.
  return value.length <= max || Array.from(value).length <= max;
};

function projectLevel(level: LevelSummary): LevelSummary {
  if (!filled(level.nombre, 120))
    throw new PersistenceInvariantError('Nivel del camino incompleto.');
  return {
    id: level.id,
    nombre: level.nombre,
    orden: level.orden,
    tipo: level.tipo,
    completado: level.completado,
    disponible: level.disponible,
    motivoNoDisponible: level.motivoNoDisponible,
  };
}

/**
 * Exactly the published UnitSummary fields. A persisted unit that cannot be
 * represented by the contract is an internal error: it is neither repaired
 * nor truncated.
 */
export function projectUnit(unit: UnitSummary): UnitSummary {
  if (
    !filled(unit.nombre, 120) ||
    !filled(unit.descripcion, 2000) ||
    unit.niveles.length < 1 ||
    unit.niveles.length > MAX_LEVELS_PER_UNIT
  )
    throw new PersistenceInvariantError('Unidad del camino incompleta.');
  return {
    id: unit.id,
    nombre: unit.nombre,
    descripcion: unit.descripcion,
    orden: unit.orden,
    completada: unit.completada,
    nivelesCompletados: unit.nivelesCompletados,
    niveles: unit.niveles.map(projectLevel),
  };
}

export interface LearningPathQueryDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  management: {
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  path: {
    findForPlayer(tx: PoolClient, playerId: string): Promise<PathUnitInput[]>;
  };
  cursors: LearningPathCursorProtection;
  clock?: () => Date;
}

/**
 * Read-only learning path of the caller. One read transaction per request:
 * the session check and the whole path share its snapshot. The rule runs on
 * the complete ordered path and only then is a page of whole units cut, so
 * the first level of a page keeps depending on the previous unit. The
 * snapshot covers one request, not a whole paginated navigation.
 */
export class LearningPathQueryService {
  constructor(private readonly d: LearningPathQueryDependencies) {}

  async list(
    player: VerifiedPlayer,
    query: Record<string, unknown>,
  ): Promise<GetLearningPathResult> {
    const parsed = parseLearningPathQuery(query);
    if (!parsed.ok) return { kind: 'rejected', code: parsed.reason };
    const { limit, cursor } = parsed.value;
    const binding = { accountId: player.accountId };
    let anchor: string | undefined;
    if (cursor !== undefined) {
      const decoded = this.d.cursors.decode(cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      anchor = decoded.position.unitId;
    }
    return this.d.runner.read(async (tx): Promise<GetLearningPathResult> => {
      const active = await this.d.management.isOwnedActive(
        tx,
        player.accountId,
        player.sessionId,
        (this.d.clock ?? (() => new Date()))(),
      );
      if (!active) return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const built = buildLearningPath(
        await this.d.path.findForPlayer(tx, player.accountId),
      );
      if (!built.ok)
        throw new PersistenceInvariantError('Orden del camino inconsistente.');
      let start = 0;
      if (anchor !== undefined) {
        const index = built.items.findIndex((unit) => unit.id === anchor);
        if (index < 0) return { kind: 'rejected', code: 'INVALID_CURSOR' };
        start = index + 1;
      }
      const slice = built.items.slice(start, start + limit);
      const more = start + slice.length < built.items.length;
      return {
        kind: 'page',
        page: {
          items: slice.map(projectUnit),
          nextCursor:
            more && slice.length > 0
              ? this.d.cursors.encode(
                  { unitId: slice[slice.length - 1].id },
                  binding,
                )
              : null,
        },
      };
    });
  }
}
