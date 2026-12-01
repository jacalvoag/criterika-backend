import { validateCardPublication } from '../collection/card-publication.js';
import { EVOLUTION_COSTS } from '../economy/purchases.js';
import type { ProblemDetailError } from '../security/admin-write-executor.js';
import { toVersion } from './admin-level-view.js';
import type {
  AdminCardRecord,
  MediaFact,
} from './repositories/admin-card.repository.js';
import type { ContentStatus } from './unit.types.js';

export interface AdminCardView {
  id: string;
  unidadId: string;
  nombre: string;
  descripcion: string;
  estado: ContentStatus;
  imagenBaseMediaId: string | null;
  evoluciones: {
    etapa: number;
    imagenMediaId: string | null;
    habilitada: boolean;
    costoGemas: number;
  }[];
  version: number;
  tieneCambiosSinPublicar: boolean;
}

/** A card never published has nothing published, so everything is pending. */
export function cardHasUnpublishedChanges(card: AdminCardRecord) {
  const p = card.publicado;
  if (p.nombre === null) return true;
  return (
    p.nombre !== card.nombre ||
    p.descripcion !== card.descripcion ||
    p.imagenBase !== card.imagenBase ||
    card.etapas.some((e) => e.imagen !== e.imagenPublicada)
  );
}

export function projectAdminCard(card: AdminCardRecord): AdminCardView {
  return {
    id: card.id,
    unidadId: card.unidadId,
    nombre: card.nombre,
    descripcion: card.descripcion,
    estado: card.estado,
    imagenBaseMediaId: card.imagenBase,
    evoluciones: card.etapas.map((e) => ({
      etapa: e.numero,
      imagenMediaId: e.imagen,
      habilitada: e.habilitada,
      costoGemas: EVOLUTION_COSTS[e.numero],
    })),
    version: toVersion(card.version),
    tieneCambiosSinPublicar: cardHasUnpublishedChanges(card),
  };
}

export interface MediaSlot {
  path: string;
  id: string;
  uso: 'CARTA_BASE' | 'EVOLUCION';
}

/** The images the draft points to, with the use each position needs. */
export const draftSlots = (card: {
  imagenBase: string | null;
  etapas: readonly { numero: number; imagen: string | null }[];
}): MediaSlot[] => {
  const slots: MediaSlot[] = [];
  if (card.imagenBase)
    slots.push({
      path: 'imagenBaseMediaId',
      id: card.imagenBase,
      uso: 'CARTA_BASE',
    });
  for (const e of card.etapas)
    if (e.imagen)
      slots.push({
        path: `evoluciones/${e.numero}/imagenMediaId`,
        id: e.imagen,
        uso: 'EVOLUCION',
      });
  return slots;
};

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** An image must exist, be active, be an image and be meant for that position. */
export function mediaErrors(
  slots: readonly MediaSlot[],
  facts: ReadonlyMap<string, MediaFact>,
): ProblemDetailError[] {
  const errors: ProblemDetailError[] = [];
  for (const slot of slots) {
    const fact = facts.get(slot.id);
    const problem = !fact
      ? ['MEDIA_NOT_FOUND', 'La imagen no existe.']
      : fact.estado !== 'ACTIVO'
        ? ['MEDIA_NOT_ACTIVE', 'La imagen no está disponible.']
        : !IMAGE_TYPES.includes(fact.tipo)
          ? ['MEDIA_NOT_IMAGE', 'El archivo no es una imagen.']
          : fact.uso !== slot.uso
            ? ['MEDIA_WRONG_USE', 'La imagen no se subió para esta posición.']
            : null;
    if (problem)
      errors.push({ path: slot.path, code: problem[0]!, message: problem[1]! });
  }
  return errors;
}

const PUBLICATION_MESSAGES: Record<string, string> = {
  MISSING_BASE_IMAGE: 'La carta necesita una imagen base.',
  MISSING_EVOLUTION_IMAGE: 'Cada evolución necesita una imagen.',
  DUPLICATE_IMAGE: 'Las cuatro imágenes deben ser distintas.',
  EVOLUTION_STAGES_OUT_OF_ORDER: 'Las etapas deben ir en orden de 1 a 3.',
  EVOLUTION_COST_MISMATCH: 'El costo de la etapa no es el fijado.',
};

/** One error per rule that stops the publication of the draft. */
export function cardPublicationErrors(
  card: AdminCardRecord,
): ProblemDetailError[] {
  const view = projectAdminCard(card);
  const result = validateCardPublication({
    imagenBaseMediaId: card.imagenBase,
    evoluciones: view.evoluciones.map((e) => ({
      ...e,
      etapa: e.etapa as 1 | 2 | 3,
    })),
  });
  if (result.ok) return [];
  return result.violations.map((v) => ({
    path:
      v.code === 'MISSING_BASE_IMAGE'
        ? 'imagenBaseMediaId'
        : 'etapa' in v
          ? `evoluciones/${v.etapa}/imagenMediaId`
          : v.code === 'DUPLICATE_IMAGE'
            ? 'imagenes'
            : 'evoluciones',
    code: v.code,
    message: PUBLICATION_MESSAGES[v.code]!,
  }));
}

/** Disabling a stage can leave later enabled ones out of reach, because purchases are sequential. */
export const laterStagesBlocked = (
  card: Pick<AdminCardView, 'evoluciones'>,
  stage: number,
) => card.evoluciones.some((e) => e.etapa > stage && e.habilitada);
