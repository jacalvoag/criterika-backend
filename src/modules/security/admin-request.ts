export type AdminRequestRejection = 'INVALID_REQUEST' | 'VALIDATION_FAILED';
export type AdminParsed<T> =
  { ok: true; value: T } | { ok: false; reason: AdminRequestRejection };

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

/** Length in code points, as the contract counts characters. */
export const codePoints = (text: string) => Array.from(text).length;

/**
 * A body made only of required-or-optional text fields with a maximum length.
 * Shape problems (not an object, empty, unknown field, missing field when
 * `complete`, a value that is not a string) are 400; a string that is blank,
 * has a NUL or is too long is 422. Nothing is trimmed: the text is stored as
 * the administrator wrote it.
 */
export function parseTextFields<K extends string>(
  body: unknown,
  limits: Record<K, number>,
  complete: boolean,
): AdminParsed<Partial<Record<K, string>>> {
  if (!isPlainObject(body)) return { ok: false, reason: 'INVALID_REQUEST' };
  const names = Object.keys(limits) as K[];
  const keys = Object.keys(body);
  if (
    keys.length === 0 ||
    keys.some((key) => !(names as string[]).includes(key)) ||
    (complete && !names.every((name) => keys.includes(name)))
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const out: Partial<Record<K, string>> = {};
  let invalid = false;
  for (const name of names) {
    if (!Object.hasOwn(body, name)) continue;
    const value = body[name];
    if (typeof value !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (
      value.includes('\0') ||
      value.trim().length === 0 ||
      codePoints(value) > limits[name]
    )
      invalid = true;
    else out[name] = value;
  }
  return invalid
    ? { ok: false, reason: 'VALIDATION_FAILED' }
    : { ok: true, value: out };
}

/** OrderedIds: only `idsOrdenados`, UUID strings; empty, over 100 or repeated is 422. */
export function parseOrderedIds(
  body: unknown,
  max = 100,
): AdminParsed<string[]> {
  if (
    !isPlainObject(body) ||
    Object.keys(body).length !== 1 ||
    !Array.isArray(body.idsOrdenados) ||
    body.idsOrdenados.some(
      (id) => typeof id !== 'string' || !UUID_PATTERN.test(id),
    )
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const ids = (body.idsOrdenados as string[]).map((id) => id.toLowerCase());
  if (ids.length === 0 || ids.length > max || new Set(ids).size !== ids.length)
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return { ok: true, value: ids };
}

/** ReasonInput: only `motivo`, 10 to 500 characters once trimmed. */
export function parseReasonBody(body: unknown): AdminParsed<string> {
  if (
    !isPlainObject(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, 'motivo') ||
    typeof body.motivo !== 'string'
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = body.motivo.trim();
  if (
    motivo.includes('\0') ||
    codePoints(motivo) < 10 ||
    codePoints(motivo) > 500
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return { ok: true, value: motivo };
}

/** Largest version that can be exposed as a JSON number and therefore match. */
export const MAX_MATCHABLE_VERSION = BigInt(Number.MAX_SAFE_INTEGER);
