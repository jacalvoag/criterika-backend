/** Only fields editable by the owner; the contract's ProfileUpdate. */
export interface ProfileChanges {
  nombre?: string;
  apellidos?: string;
}

export type ProfileRequestRejection =
  'INVALID_REQUEST' | 'VALIDATION_FAILED' | 'IF_MATCH_REQUIRED';

type Parsed<T> =
  { ok: true; value: T } | { ok: false; reason: ProfileRequestRejection };

const MAX_NAME_LENGTH = 120;

/**
 * If-Match: one strong "v<positive integer>", the contract's pattern. Absence
 * is 428; any other shape (wildcard, weak, list, zero, leading zeros, spaces)
 * is 400. The number stays a bigint: whether it can match a version is decided
 * against the stored one, never by rounding it to a double.
 */
export function parseProfileIfMatch(value: unknown): Parsed<bigint> {
  if (value === undefined) return { ok: false, reason: 'IF_MATCH_REQUIRED' };
  if (typeof value !== 'string')
    return { ok: false, reason: 'INVALID_REQUEST' };
  const match = /^"v([1-9][0-9]*)"$/.exec(value);
  if (!match) return { ok: false, reason: 'INVALID_REQUEST' };
  return { ok: true, value: BigInt(match[1]) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

/**
 * ProfileUpdate: nombre, apellidos or both. Shape problems (not an object,
 * empty, unknown field, null, non-string) are 400; a name rule broken by a
 * string (blank, NUL, over 120 characters) is 422. The registration rule
 * applies: trimmed, at least one character, at most 120 code points.
 */
export function parseProfileChanges(body: unknown): Parsed<ProfileChanges> {
  if (!isPlainObject(body)) return { ok: false, reason: 'INVALID_REQUEST' };
  const keys = Object.keys(body);
  if (
    keys.length === 0 ||
    keys.some((key) => key !== 'nombre' && key !== 'apellidos') ||
    keys.some((key) => typeof body[key] !== 'string')
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const changes: ProfileChanges = {};
  for (const key of keys as ('nombre' | 'apellidos')[]) {
    const name = (body[key] as string).trim();
    if (
      name.length === 0 ||
      name.includes('\0') ||
      Array.from(name).length > MAX_NAME_LENGTH
    )
      return { ok: false, reason: 'VALIDATION_FAILED' };
    changes[key] = name;
  }
  return { ok: true, value: changes };
}
