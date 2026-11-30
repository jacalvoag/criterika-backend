import { parseSessionLimit } from '../auth/player-session-management.js';
import {
  parseTextFields,
  type AdminParsed,
} from '../security/admin-request.js';

export const ADMIN_UNIT_QUERY_FIELDS = ['cursor', 'limit'] as const;
const LIMITS = { nombre: 120, descripcion: 2000 } as const;

export interface UnitFields {
  nombre: string;
  descripcion: string;
}

/** UnitInput: both fields. */
export function parseUnitInput(body: unknown): AdminParsed<UnitFields> {
  const parsed = parseTextFields(body, LIMITS, true);
  return parsed.ok ? { ok: true, value: parsed.value as UnitFields } : parsed;
}

/** UnitUpdate: at least one of the two. */
export function parseUnitUpdate(
  body: unknown,
): AdminParsed<Partial<UnitFields>> {
  return parseTextFields(body, LIMITS, false);
}

export interface AdminUnitQuery {
  limit: number;
  cursor: string | undefined;
}

/** Unknown or repeated parameters are 400 before this runs; a limit out of 1 to 100 is 422. */
export function parseAdminUnitQuery(
  query: Record<string, unknown>,
): AdminParsed<AdminUnitQuery> {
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
