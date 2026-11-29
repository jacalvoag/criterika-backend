import { parseProfileIfMatch } from '../accounts/player-profile-request.js';
import type { LegalDraftInput } from './repositories/legal-document.types.js';

export type DraftRequestRejection =
  'INVALID_REQUEST' | 'VALIDATION_FAILED' | 'IF_MATCH_REQUIRED';

type Parsed<T> =
  { ok: true; value: T } | { ok: false; reason: DraftRequestRejection };

const BODY_FIELDS = [
  'tipo',
  'version',
  'contenidoMarkdown',
  'tipoCambio',
  'finalidades',
] as const;
const PURPOSE_FIELDS = ['id', 'descripcion', 'necesaria'] as const;
const TYPES = ['TERMINOS', 'AVISO_PRIVACIDAD'] as const;
const CHANGES = ['EDITORIAL', 'CONTRACTUAL', 'NUEVA_FINALIDAD'] as const;
const PURPOSE_CODE = /^[a-z][a-z0-9_]{2,63}(?![\s\S])/;
export const MAX_PURPOSES = 30;
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const invalid = { ok: false, reason: 'INVALID_REQUEST' } as const;
const failed = { ok: false, reason: 'VALIDATION_FAILED' } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

/** Exactly the declared fields, each present once: any other shape is a 400. */
function hasExactFields(
  value: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === fields.length &&
    fields.every((f) => Object.hasOwn(value, f))
  );
}

/**
 * Length in Unicode code points, never UTF-16 units. NUL and unpaired
 * surrogates (not representable in UTF-8) are rejected, not removed, and the
 * text is never trimmed or normalized.
 */
function textWithin(value: string, min: number, max: number): boolean {
  if (value.includes('\0') || LONE_SURROGATE.test(value)) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

/**
 * LegalDocumentInput. Structure problems (not an object, a missing or extra
 * field, a wrong JSON type) are 400; a value outside the rules (unknown enum
 * value, length, duplicate or malformed code, purposes for the terms,
 * necesaria other than true) is 422. The accepted values are returned as
 * received.
 */
export function parseLegalDraftBody(body: unknown): Parsed<LegalDraftInput> {
  if (!isPlainObject(body) || !hasExactFields(body, BODY_FIELDS))
    return invalid;
  const { tipo, version, contenidoMarkdown, tipoCambio, finalidades } = body;
  if (
    typeof tipo !== 'string' ||
    typeof version !== 'string' ||
    typeof contenidoMarkdown !== 'string' ||
    typeof tipoCambio !== 'string' ||
    !Array.isArray(finalidades)
  )
    return invalid;
  // Structure of every purpose first, so a shape problem is always a 400.
  const items: Record<string, unknown>[] = [];
  for (const item of finalidades as unknown[]) {
    if (
      !isPlainObject(item) ||
      !hasExactFields(item, PURPOSE_FIELDS) ||
      typeof item['id'] !== 'string' ||
      typeof item['descripcion'] !== 'string' ||
      typeof item['necesaria'] !== 'boolean'
    )
      return invalid;
    items.push(item);
  }
  const purposes: LegalDraftInput['finalidades'] = [];
  for (const item of items) {
    if (
      item['necesaria'] !== true ||
      !PURPOSE_CODE.test(item['id'] as string) ||
      !textWithin(item['descripcion'] as string, 1, 2000)
    )
      return failed;
    purposes.push({
      id: item['id'] as string,
      descripcion: item['descripcion'] as string,
      necesaria: true,
    });
  }
  if (
    !(TYPES as readonly string[]).includes(tipo) ||
    !(CHANGES as readonly string[]).includes(tipoCambio) ||
    !textWithin(version, 1, 40) ||
    !textWithin(contenidoMarkdown, 50, 100000) ||
    purposes.length > MAX_PURPOSES ||
    (tipo === 'TERMINOS' && purposes.length > 0) ||
    new Set(purposes.map((p) => p.id)).size !== purposes.length
  )
    return failed;
  return {
    ok: true,
    value: {
      tipo: tipo as LegalDraftInput['tipo'],
      version,
      contenidoMarkdown,
      tipoCambio: tipoCambio as LegalDraftInput['tipoCambio'],
      finalidades: purposes,
    },
  };
}

/**
 * If-Match of the replacement: one strong "v<positive integer>" (absent: 428;
 * weak, wildcard, list, zero, leading zeros or spaces: 400). The number stays
 * a bigint so that a huge value is a version that simply does not match.
 */
export function parseDraftIfMatch(value: unknown): Parsed<bigint> {
  return parseProfileIfMatch(value);
}

/** Largest version that can be exposed as a JSON number and therefore match. */
export const MAX_MATCHABLE_VERSION = BigInt(Number.MAX_SAFE_INTEGER);
