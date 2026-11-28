import { buildLearningPath } from '../content/learning-path.js';
import type { PathUnitInput } from '../content/learning-path.types.js';

/** Schema ProgressSummary of the OpenAPI contract. */
export interface ProgressSummaryView {
  unidadesCompletadas: number;
  nivelesCompletados: number;
  siguienteNivelId: string | null;
  cartasObtenidas: number;
  evolucionesObtenidas: number;
  terminosDesbloqueados: number;
}

export interface ProgressFacts {
  /** Whole ordered path from GameContentRepository.findLearningPath. */
  path: readonly PathUnitInput[];
  /** First approvals from PostgresEconomyReadRepository.getOwned. */
  aprobaciones: readonly { nivelId: string }[];
  cartasObtenidas: number;
  evolucionesObtenidas: number;
  terminosDesbloqueados: number;
}

export type ProgressResult =
  | { ok: true; progress: ProgressSummaryView }
  | { ok: false; reason: 'INCONSISTENT_PATH' };

/**
 * Completed units and the next eligible level come from buildLearningPath, so
 * they follow the same availability rules as the learning path. The next
 * eligible level is the first available level not yet completed, in path order;
 * null when there is none. Completed levels count every approved level, even if
 * it is disabled now (completed progress is not removed).
 */
export function summarizeProgress(facts: ProgressFacts): ProgressResult {
  const path = buildLearningPath(facts.path);
  if (!path.ok) return { ok: false, reason: 'INCONSISTENT_PATH' };
  const next = path.items
    .flatMap((unit) => unit.niveles)
    .find((level) => level.disponible && !level.completado);
  return {
    ok: true,
    progress: {
      unidadesCompletadas: path.items.filter((unit) => unit.completada).length,
      nivelesCompletados: new Set(facts.aprobaciones.map((a) => a.nivelId))
        .size,
      siguienteNivelId: next?.id ?? null,
      cartasObtenidas: facts.cartasObtenidas,
      evolucionesObtenidas: facts.evolucionesObtenidas,
      terminosDesbloqueados: facts.terminosDesbloqueados,
    },
  };
}
