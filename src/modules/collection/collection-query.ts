import { parseSessionLimit } from '../auth/player-session-management.js';

export const COLLECTION_QUERY_FIELDS = ['cursor', 'limit'] as const;

export interface CollectionQuery {
  limit: number;
  cursor: string | undefined;
}
export type CollectionQueryResult =
  | { ok: true; value: CollectionQuery }
  | { ok: false; reason: 'VALIDATION_FAILED' };

/**
 * Shape problems (unknown, repeated or nested fields, a body) are answered as
 * 400 by the controller before this runs; a limit outside 1 to 100 is a 422.
 */
export function parseCollectionQuery(
  query: Record<string, unknown>,
): CollectionQueryResult {
  const limit = parseSessionLimit(query.limit);
  if (!limit.ok) return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      limit: limit.value,
      cursor: typeof query.cursor === 'string' ? query.cursor : undefined,
    },
  };
}
