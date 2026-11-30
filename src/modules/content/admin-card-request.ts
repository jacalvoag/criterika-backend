import {
  codePoints,
  isPlainObject,
  UUID_PATTERN,
  type AdminParsed,
} from '../security/admin-request.js';

export interface CardFields {
  nombre: string;
  descripcion: string;
  /** Absent leaves the draft image as it is; null clears it. */
  imagenBase?: string | null;
  /** Absent leaves every stage image as it is; present replaces all three. */
  evoluciones?: { etapa: number; imagen: string }[];
}

const MAX_NAME = 120;
const MAX_DESCRIPTION = 2000;
const KEYS = ['nombre', 'descripcion', 'imagenBaseMediaId', 'evoluciones'];

const text = (value: unknown, max: number) =>
  typeof value === 'string' &&
  !value.includes('\0') &&
  value.trim().length > 0 &&
  codePoints(value) <= max;

/**
 * CardInput. Shape problems (unknown fields, wrong JSON types, malformed ids,
 * a stage outside 1-3, more than three stages) are 400. Blank or oversized
 * texts and repeated stages are 422.
 */
export function parseCardInput(body: unknown): AdminParsed<CardFields> {
  if (!isPlainObject(body)) return { ok: false, reason: 'INVALID_REQUEST' };
  if (Object.keys(body).some((k) => !KEYS.includes(k)))
    return { ok: false, reason: 'INVALID_REQUEST' };
  if (typeof body.nombre !== 'string' || typeof body.descripcion !== 'string')
    return { ok: false, reason: 'INVALID_REQUEST' };
  let invalid = !text(body.nombre, MAX_NAME);
  invalid ||= !text(body.descripcion, MAX_DESCRIPTION);
  const out: CardFields = {
    nombre: body.nombre,
    descripcion: body.descripcion,
  };
  if (Object.hasOwn(body, 'imagenBaseMediaId')) {
    const image = body.imagenBaseMediaId;
    if (
      image !== null &&
      (typeof image !== 'string' || !UUID_PATTERN.test(image))
    )
      return { ok: false, reason: 'INVALID_REQUEST' };
    out.imagenBase = image === null ? null : image.toLowerCase();
  }
  if (Object.hasOwn(body, 'evoluciones')) {
    const items = body.evoluciones;
    if (!Array.isArray(items) || items.length > 3)
      return { ok: false, reason: 'INVALID_REQUEST' };
    const stages: { etapa: number; imagen: string }[] = [];
    for (const item of items) {
      if (
        !isPlainObject(item) ||
        Object.keys(item).length !== 2 ||
        !Number.isInteger(item.etapa) ||
        (item.etapa as number) < 1 ||
        (item.etapa as number) > 3 ||
        typeof item.imagenMediaId !== 'string' ||
        !UUID_PATTERN.test(item.imagenMediaId)
      )
        return { ok: false, reason: 'INVALID_REQUEST' };
      stages.push({
        etapa: item.etapa as number,
        imagen: item.imagenMediaId.toLowerCase(),
      });
    }
    if (new Set(stages.map((s) => s.etapa)).size !== stages.length)
      invalid = true;
    out.evoluciones = stages;
  }
  return invalid
    ? { ok: false, reason: 'VALIDATION_FAILED' }
    : { ok: true, value: out };
}
