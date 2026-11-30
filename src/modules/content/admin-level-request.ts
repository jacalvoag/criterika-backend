import {
  codePoints,
  isPlainObject,
  UUID_PATTERN,
  type AdminParsed,
} from '../security/admin-request.js';
import type { LevelType } from './unit.types.js';

export interface LevelFields {
  nombre: string;
  tipo: LevelType;
}
export interface LevelChanges {
  nombre?: string;
  tipo?: LevelType;
  terminosIds?: string[];
}

const TYPES: readonly string[] = ['NORMAL', 'FINAL_UNIDAD'];
const MAX_NAME = 120;
const MAX_TERMS = 100;

/**
 * Shared by LevelInput and LevelUpdate. Shape problems (not an object, empty,
 * an unknown field, a wrong JSON type, a malformed id) are 400; a name that is
 * blank or too long, an unknown type, or too many or repeated terms are 422.
 */
function parse(body: unknown, complete: boolean): AdminParsed<LevelChanges> {
  if (!isPlainObject(body)) return { ok: false, reason: 'INVALID_REQUEST' };
  const allowed = complete
    ? ['nombre', 'tipo']
    : ['nombre', 'tipo', 'terminosIds'];
  const keys = Object.keys(body);
  if (
    keys.length === 0 ||
    keys.some((k) => !allowed.includes(k)) ||
    (complete && keys.length !== 2)
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const out: LevelChanges = {};
  let invalid = false;
  if (Object.hasOwn(body, 'nombre')) {
    if (typeof body.nombre !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (
      body.nombre.includes('\0') ||
      body.nombre.trim().length === 0 ||
      codePoints(body.nombre) > MAX_NAME
    )
      invalid = true;
    else out.nombre = body.nombre;
  }
  if (Object.hasOwn(body, 'tipo')) {
    if (typeof body.tipo !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (!TYPES.includes(body.tipo)) invalid = true;
    else out.tipo = body.tipo as LevelType;
  }
  if (Object.hasOwn(body, 'terminosIds')) {
    const ids = body.terminosIds;
    if (
      !Array.isArray(ids) ||
      ids.some((id) => typeof id !== 'string' || !UUID_PATTERN.test(id))
    )
      return { ok: false, reason: 'INVALID_REQUEST' };
    const normalized = (ids as string[]).map((id) => id.toLowerCase());
    if (
      normalized.length > MAX_TERMS ||
      new Set(normalized).size !== normalized.length
    )
      invalid = true;
    else out.terminosIds = normalized;
  }
  return invalid
    ? { ok: false, reason: 'VALIDATION_FAILED' }
    : { ok: true, value: out };
}

/** LevelInput: name and type, both required. */
export function parseLevelInput(body: unknown): AdminParsed<LevelFields> {
  const parsed = parse(body, true);
  return parsed.ok ? { ok: true, value: parsed.value as LevelFields } : parsed;
}

/** LevelUpdate: at least one of name, type and terms. */
export function parseLevelUpdate(body: unknown): AdminParsed<LevelChanges> {
  return parse(body, false);
}
