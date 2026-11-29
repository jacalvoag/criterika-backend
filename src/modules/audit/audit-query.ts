import type { AuditFilters } from './repositories/audit-read.repository.js';
import { parseSessionLimit } from '../auth/player-session-management.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
export const AUDIT_QUERY_FIELDS = [
  'cursor',
  'limit',
  'administradorId',
  'accion',
  'recursoTipo',
  'desde',
  'hasta',
] as const;

export interface AuditQuery {
  filters: AuditFilters;
  limit: number;
  cursor: string | undefined;
}
export type AuditQueryResult =
  | { ok: true; value: AuditQuery }
  | { ok: false; reason: 'INVALID_REQUEST' | 'VALIDATION_FAILED' };

/** Text filter: 1 to `max` code points, no NUL (PostgreSQL rejects it). */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const length = Array.from(value).length;
  return length >= 1 && length <= max ? value : null;
}

/**
 * RFC 3339 UTC with the Z suffix, one to six fractional digits. Returns a
 * canonical string with six digits (microseconds are kept) or null when it
 * is not a real calendar instant.
 */
export function parseAuditInstant(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = INSTANT.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, frac = ''] = m;
  const whole = `${y}-${mo}-${d}T${h}:${mi}:${sec}.000Z`;
  const parsed = new Date(whole);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== whole)
    return null;
  return `${y}-${mo}-${d}T${h}:${mi}:${sec}.${frac.padEnd(6, '0')}Z`;
}

/**
 * Shape problems (unknown or repeated fields, non-text values) are decided by
 * the controller as 400 before this runs; here a value that breaks its rule is
 * a 422: UUID, text length, instants, an inverted interval and the limit.
 */
export function parseAuditQuery(
  query: Record<string, unknown>,
): AuditQueryResult {
  const invalid = { ok: false, reason: 'VALIDATION_FAILED' } as const;
  const limit = parseSessionLimit(query.limit);
  if (!limit.ok) return invalid;
  const filters: AuditFilters = {};
  if (query.administradorId !== undefined) {
    if (
      typeof query.administradorId !== 'string' ||
      !UUID.test(query.administradorId)
    )
      return invalid;
    filters.administradorId = query.administradorId.toLowerCase();
  }
  if (query.accion !== undefined) {
    const accion = text(query.accion, 80);
    if (accion === null) return invalid;
    filters.accion = accion;
  }
  if (query.recursoTipo !== undefined) {
    const recursoTipo = text(query.recursoTipo, 120);
    if (recursoTipo === null) return invalid;
    filters.recursoTipo = recursoTipo;
  }
  for (const name of ['desde', 'hasta'] as const) {
    if (query[name] === undefined) continue;
    const instant = parseAuditInstant(query[name]);
    if (instant === null) return invalid;
    filters[name] = instant;
  }
  if (
    typeof filters.desde === 'string' &&
    typeof filters.hasta === 'string' &&
    filters.desde > filters.hasta
  )
    return invalid;
  return {
    ok: true,
    value: {
      filters,
      limit: limit.value,
      cursor: typeof query.cursor === 'string' ? query.cursor : undefined,
    },
  };
}
