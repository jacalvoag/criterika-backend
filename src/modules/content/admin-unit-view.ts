import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { ProblemDetailError } from '../security/admin-write-executor.js';
import type {
  AdminUnitRecord,
  UnitFacts,
} from './repositories/admin-unit.repository.js';
import {
  validateUnitPublication,
  type UnitPublicationViolation,
} from './unit-publication.js';
import type { ContentStatus } from './unit.types.js';

/** The contract's AdminUnit. */
export interface AdminUnitView {
  id: string;
  nombre: string;
  descripcion: string;
  orden: number;
  estado: ContentStatus;
  estructuraFijada: boolean;
  cartaId: string | null;
  nivelesIds: string[];
  advertencias: string[];
  version: number;
}

/** Strong ETag of the contract: "v<version>". */
export const unitEtag = (version: number | bigint) => `"v${version}"`;

const MESSAGES: Record<UnitPublicationViolation['code'], string> = {
  NO_LEVELS: 'La unidad no tiene niveles.',
  FINAL_LEVEL_COUNT: 'La unidad necesita exactamente un nivel final.',
  FINAL_LEVEL_NOT_LAST: 'El nivel final debe ser el último de la unidad.',
  LEVEL_NOT_PUBLISHED: 'Todos los niveles de la unidad deben estar publicados.',
  MISSING_CARD: 'Falta la carta de la unidad.',
  CARD_NOT_OWN: 'La carta no pertenece a la unidad.',
  CARD_NOT_PUBLISHED: 'La carta de la unidad debe estar publicada.',
};
export const PROGRESSION_WARNING =
  'La progresión hacia las unidades siguientes queda bloqueada mientras esta unidad esté deshabilitada.';

function violationsOf(unit: AdminUnitRecord, facts: UnitFacts) {
  const result = validateUnitPublication({
    unit: { id: unit.id, cartaId: unit.cartaId },
    levels: facts.levels,
    card: facts.card,
  });
  return result.ok ? [] : result.violations;
}

/** Why the unit cannot be published now, as Problem `errors`. */
export function publicationErrors(
  unit: AdminUnitRecord,
  facts: UnitFacts,
): ProblemDetailError[] {
  return violationsOf(unit, facts)
    .slice(0, 100)
    .map((v) => ({
      path: 'levelId' in v ? `nivelesIds/${v.levelId}` : 'unidad',
      code: v.code,
      message: MESSAGES[v.code],
    }));
}

/**
 * Warnings the administrator should see: what blocks publishing (while it is
 * not published) and the progression block of a disabled unit that has
 * published units after it.
 */
export function unitWarnings(
  unit: AdminUnitRecord,
  facts: UnitFacts,
  lastPublishedOrder: number | null,
): string[] {
  const warnings: string[] = [];
  if (
    unit.estado === 'DESHABILITADO' &&
    lastPublishedOrder !== null &&
    lastPublishedOrder > unit.orden
  )
    warnings.push(PROGRESSION_WARNING);
  if (unit.estado !== 'PUBLICADO')
    for (const v of violationsOf(unit, facts)) {
      const text = MESSAGES[v.code];
      if (!warnings.includes(text)) warnings.push(text);
    }
  return warnings.slice(0, 20);
}

export function projectAdminUnit(
  unit: AdminUnitRecord,
  advertencias: string[],
): AdminUnitView {
  if (unit.version > BigInt(Number.MAX_SAFE_INTEGER))
    throw new PersistenceInvariantError('Versión de unidad no representable.');
  return {
    id: unit.id,
    nombre: unit.nombre,
    descripcion: unit.descripcion,
    orden: unit.orden,
    estado: unit.estado,
    estructuraFijada: unit.estructuraFijada,
    cartaId: unit.cartaId,
    nivelesIds: unit.nivelesIds,
    advertencias,
    version: Number(unit.version),
  };
}
