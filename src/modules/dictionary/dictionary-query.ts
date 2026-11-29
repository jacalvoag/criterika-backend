import { parseSessionLimit } from '../auth/player-session-management.js';
import type { DictionaryFilters } from './repositories/dictionary-read.repository.js';

export const DICTIONARY_QUERY_FIELDS = [
  'q',
  'categoria',
  'limit',
  'cursor',
] as const;

export interface DictionaryQuery {
  filters: DictionaryFilters;
  limit: number;
  cursor: string | undefined;
}
export type DictionaryQueryResult =
  | { ok: true; value: DictionaryQuery }
  | { ok: false; reason: 'VALIDATION_FAILED' };

/** 1 to 120 code points and no NUL (PostgreSQL rejects it); nothing is normalized. */
function text(value: unknown): string | null {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const length = Array.from(value).length;
  return length >= 1 && length <= 120 ? value : null;
}

/**
 * Shape problems (unknown, repeated or nested fields, a body) are answered as
 * 400 by the controller before this runs. A value that breaks its rule is 422.
 */
export function parseDictionaryQuery(
  query: Record<string, unknown>,
): DictionaryQueryResult {
  const invalid = { ok: false, reason: 'VALIDATION_FAILED' } as const;
  const limit = parseSessionLimit(query.limit);
  if (!limit.ok) return invalid;
  const filters: DictionaryFilters = {};
  for (const name of ['q', 'categoria'] as const) {
    if (query[name] === undefined) continue;
    const value = text(query[name]);
    if (value === null) return invalid;
    filters[name] = value;
  }
  return {
    ok: true,
    value: {
      filters,
      limit: limit.value,
      cursor: typeof query.cursor === 'string' ? query.cursor : undefined,
    },
  };
}
