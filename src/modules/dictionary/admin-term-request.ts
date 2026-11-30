import { parseSessionLimit } from '../auth/player-session-management.js';

export const ADMIN_TERM_QUERY_FIELDS = ['cursor', 'limit', 'q'] as const;
export type TermRequestRejection = 'INVALID_REQUEST' | 'VALIDATION_FAILED';
type Parsed<T> =
  { ok: true; value: T } | { ok: false; reason: TermRequestRejection };

export interface TermFields {
  nombre: string;
  categoria: string;
  definicion: string;
  ejemplo: string;
  fuenteUrl: string | null;
}
const TEXT_LIMITS = {
  nombre: 120,
  categoria: 120,
  definicion: 2000,
  ejemplo: 2000,
} as const;
const MAX_URL = 2048;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

const length = (text: string) => Array.from(text).length;

/** The source must be an absolute http or https address. */
function validSource(text: string): boolean {
  if (text.includes('\0') || text.length > MAX_URL) return false;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * TermInput (complete) or TermUpdate (at least one field). A body that is not
 * an object, an empty update, an unknown field, a null where null is not
 * allowed or a value that is not a string is a 400; a string that breaks a
 * length rule, has a NUL, is blank or is not a usable address is a 422.
 */
export function parseTermBody(
  body: unknown,
  complete: true,
): Parsed<TermFields>;
export function parseTermBody(
  body: unknown,
  complete: false,
): Parsed<Partial<TermFields>>;
export function parseTermBody(
  body: unknown,
  complete: boolean,
): Parsed<Partial<TermFields>> {
  if (!isPlainObject(body)) return { ok: false, reason: 'INVALID_REQUEST' };
  const keys = Object.keys(body);
  const allowed = [...Object.keys(TEXT_LIMITS), 'fuenteUrl'];
  if (
    keys.length === 0 ||
    keys.some((key) => !allowed.includes(key)) ||
    (complete &&
      !(Object.keys(TEXT_LIMITS) as string[]).every((k) => keys.includes(k)))
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const out: Partial<TermFields> = {};
  let invalid = false;
  for (const key of Object.keys(TEXT_LIMITS) as (keyof typeof TEXT_LIMITS)[]) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (typeof value !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (
      value.includes('\0') ||
      value.trim().length === 0 ||
      length(value) > TEXT_LIMITS[key]
    )
      invalid = true;
    else out[key] = value;
  }
  if (Object.hasOwn(body, 'fuenteUrl')) {
    const source = body.fuenteUrl;
    if (source === null) out.fuenteUrl = null;
    else if (typeof source !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    else if (!validSource(source)) invalid = true;
    else out.fuenteUrl = source;
  }
  return invalid
    ? { ok: false, reason: 'VALIDATION_FAILED' }
    : { ok: true, value: out };
}

/** ReasonInput: only `motivo`, 10 to 500 characters once trimmed. */
export function parseReasonBody(body: unknown): Parsed<string> {
  if (
    !isPlainObject(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, 'motivo') ||
    typeof body.motivo !== 'string'
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = body.motivo.trim();
  if (motivo.includes('\0') || length(motivo) < 10 || length(motivo) > 500)
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return { ok: true, value: motivo };
}

export interface AdminTermQuery {
  limit: number;
  cursor: string | undefined;
  q: string | undefined;
}

/** Shape problems are 400 before this runs; a limit or search out of range is 422. */
export function parseAdminTermQuery(
  query: Record<string, unknown>,
): Parsed<AdminTermQuery> {
  const limit = parseSessionLimit(query.limit);
  if (!limit.ok) return { ok: false, reason: 'VALIDATION_FAILED' };
  let q: string | undefined;
  if (query.q !== undefined) {
    if (
      typeof query.q !== 'string' ||
      query.q.includes('\0') ||
      length(query.q) < 1 ||
      length(query.q) > 120
    )
      return { ok: false, reason: 'VALIDATION_FAILED' };
    q = query.q;
  }
  return {
    ok: true,
    value: {
      limit: limit.value,
      cursor: typeof query.cursor === 'string' ? query.cursor : undefined,
      q,
    },
  };
}
