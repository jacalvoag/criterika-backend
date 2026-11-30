import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { ProblemDetailError } from '../security/admin-write-executor.js';
import type { AdminActivityRecord } from './admin-activity.repository.types.js';
import type {
  ActivityContent,
  ActivityCriteria,
} from './admin-activity-content.js';
import { boardFingerprint, isBoardContent } from './board-fingerprint.js';
import { validateLevelComposition } from './level-composition.js';
import type {
  AdminLevelRecord,
  PublishedLevel,
  RevisionActivity,
} from './repositories/admin-level.repository.js';
import type { ContentStatus, LevelType } from './unit.types.js';

export interface BoardGenerationView {
  id: string;
  actividadId: string;
  tipo: 'SOPA_LETRAS' | 'CRUCIGRAMA';
  filas: number;
  columnas: number;
  cuadricula: string[];
  ubicaciones: unknown[];
  aprobada: boolean;
  generadaEn: string;
}

/** The contract's AdminActivity: administrators see solutions, players never get this. */
export interface AdminActivityView {
  id: string;
  nivelId: string;
  posicion: number;
  instrucciones: string;
  contenido: ActivityContent;
  criterio: ActivityCriteria;
  generacion: BoardGenerationView | null;
  version: number;
}

export interface AdminLevelView {
  id: string;
  unidadId: string;
  nombre: string;
  tipo: LevelType;
  orden: number;
  estado: ContentStatus;
  tieneCambiosSinPublicar: boolean;
  terminosIds: string[];
  actividadesBorrador: AdminActivityView[];
  revisionPublicada: number | null;
  version: number;
}

export const toVersion = (value: bigint) => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new PersistenceInvariantError('Versión no representable.');
  return Number(value);
};

/** Whether the board of this activity was generated for the words and size it has now. */
export function boardIsCurrent(activity: AdminActivityRecord) {
  const generation = activity.generacion;
  return (
    generation !== null &&
    isBoardContent(activity.contenido) &&
    generation.tipo === activity.contenido.tipo &&
    generation.huella.equals(boardFingerprint(activity.contenido))
  );
}

/** The approved board only counts while it still matches the content. */
export const boardIsApproved = (activity: AdminActivityRecord) =>
  boardIsCurrent(activity) && activity.generacion!.aprobada;

function generationView(
  activity: AdminActivityRecord,
): BoardGenerationView | null {
  const generation = activity.generacion;
  if (!generation || !boardIsCurrent(activity)) return null;
  const d = generation.distribucion as Record<string, unknown> | null;
  if (
    !d ||
    typeof d.filas !== 'number' ||
    typeof d.columnas !== 'number' ||
    !Array.isArray(d.cuadricula) ||
    !Array.isArray(d.ubicaciones)
  )
    throw new PersistenceInvariantError('Distribución de tablero inválida.');
  return {
    id: generation.id,
    actividadId: activity.id,
    tipo: generation.tipo,
    filas: d.filas,
    columnas: d.columnas,
    cuadricula: d.cuadricula as string[],
    ubicaciones: d.ubicaciones,
    aprobada: generation.aprobada,
    generadaEn: generation.generadaEn.toISOString(),
  };
}

export function projectAdminActivity(
  activity: AdminActivityRecord,
): AdminActivityView {
  return {
    id: activity.id,
    nivelId: activity.nivelId,
    posicion: activity.posicion,
    instrucciones: activity.instrucciones,
    contenido: activity.contenido,
    criterio: activity.criterio,
    generacion: generationView(activity),
    version: toVersion(activity.version),
  };
}

/** Frozen form of one draft activity: board content carries the approved layout. */
export function revisionActivities(
  activities: readonly AdminActivityRecord[],
): RevisionActivity[] {
  return activities.map((a, index) => ({
    id: a.id,
    posicion: index + 1,
    tipo: a.tipo,
    instrucciones: a.instrucciones,
    contenido: isBoardContent(a.contenido)
      ? { ...a.contenido, distribucion: a.generacion?.distribucion ?? null }
      : a.contenido,
    criterio: a.criterio,
  }));
}

/** Key order must not matter when comparing what was frozen with what is in the draft. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** A level never published has nothing published, so everything is pending. */
export function hasUnpublishedChanges(
  level: AdminLevelRecord,
  activities: readonly AdminActivityRecord[],
  published: PublishedLevel | undefined,
): boolean {
  if (!published) return true;
  if (published.nombre !== level.nombre) return true;
  if (canonical(published.terminosIds) !== canonical(level.terminosIds))
    return true;
  const draft = revisionActivities(activities).map((a) => ({
    actividadId: a.id,
    posicion: a.posicion,
    tipo: a.tipo,
    instrucciones: a.instrucciones,
    contenido: a.contenido,
    criterio: a.criterio,
  }));
  return canonical(draft) !== canonical(published.actividades);
}

export function projectAdminLevel(
  level: AdminLevelRecord,
  activities: readonly AdminActivityRecord[],
  published: PublishedLevel | undefined,
): AdminLevelView {
  return {
    id: level.id,
    unidadId: level.unidadId,
    nombre: level.nombre,
    tipo: level.tipo,
    orden: level.orden,
    estado: level.estado,
    tieneCambiosSinPublicar: hasUnpublishedChanges(
      level,
      activities,
      published,
    ),
    terminosIds: level.terminosIds,
    actividadesBorrador: activities.map(projectAdminActivity),
    revisionPublicada: level.revisionNumero,
    version: toVersion(level.version),
  };
}

const COMPOSITION_MESSAGES = {
  TOO_FEW_ACTIVITIES: 'El nivel necesita al menos 3 actividades.',
  TOO_MANY_ACTIVITIES: 'El nivel admite como máximo 6 actividades.',
  TOO_MANY_OF_TYPE: 'El nivel admite como máximo dos actividades por tipo.',
} as const;

/** One error per rule that stops the publication of the draft. */
export function levelPublicationErrors(
  activities: readonly AdminActivityRecord[],
): ProblemDetailError[] {
  const errors: ProblemDetailError[] = [];
  const composition = validateLevelComposition(
    activities.map((a) => ({ tipo: a.tipo })),
  );
  if (!composition.ok)
    for (const v of composition.violations)
      errors.push({
        path: 'actividadesBorrador',
        code: v.code,
        message: COMPOSITION_MESSAGES[v.code],
      });
  for (const a of activities)
    if (isBoardContent(a.contenido) && !boardIsApproved(a))
      errors.push({
        path: `actividadesBorrador/${a.id}`,
        code: 'BOARD_NOT_APPROVED',
        message: 'El tablero debe estar aprobado para el contenido actual.',
      });
  return errors;
}

export const levelEtag = (version: number | bigint) => `"v${version}"`;
