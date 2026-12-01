import { parseSessionLimit } from '../auth/player-session-management.js';
import { onlyKeys, reason } from '../accounts/admin-player-request.js';
import { isPlainObject, UUID_PATTERN } from '../security/admin-request.js';
import type { AdminParsed } from '../security/admin-request.js';

export const ADMIN_MODERATION_PAGE_FIELDS = ['cursor', 'limit'] as const;
export const ADMIN_CASE_QUERY_FIELDS = ['cursor', 'limit', 'estado'] as const;
export const TEMPORARY_SANCTION_DAYS = [1, 3, 7] as const;

export interface ModerationPageQuery {
  limit: number;
  cursor: string | undefined;
}

export function parseModerationPage(
  query: Record<string, unknown>,
): AdminParsed<ModerationPageQuery> {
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

export interface CaseQuery extends ModerationPageQuery {
  estado: 'PENDIENTE' | 'RESUELTO' | undefined;
}

export function parseCaseQuery(
  query: Record<string, unknown>,
): AdminParsed<CaseQuery> {
  const page = parseModerationPage(query);
  const estado = query.estado;
  if (
    !page.ok ||
    (estado !== undefined && estado !== 'PENDIENTE' && estado !== 'RESUELTO')
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return { ok: true, value: { ...page.value, estado } };
}

export type SanctionFields =
  | { tipo: 'TEMPORAL'; duracionDias: 1 | 3 | 7; motivo: string }
  | { tipo: 'BLOQUEO'; motivo: string };

/** SanctionInput: a closed union discriminated by `tipo`. */
export function parseSanctionInput(body: unknown): AdminParsed<SanctionFields> {
  if (!isPlainObject(body)) return { ok: false, reason: 'INVALID_REQUEST' };
  if (body.tipo === 'TEMPORAL') {
    if (
      !onlyKeys(body, ['tipo', 'duracionDias', 'motivo']) ||
      !Object.hasOwn(body, 'duracionDias') ||
      !Object.hasOwn(body, 'motivo') ||
      typeof body.duracionDias !== 'number' ||
      !Number.isSafeInteger(body.duracionDias)
    )
      return { ok: false, reason: 'INVALID_REQUEST' };
    const motivo = reason(body.motivo);
    if (!motivo.ok) return motivo;
    const days = TEMPORARY_SANCTION_DAYS.find((d) => d === body.duracionDias);
    if (!days) return { ok: false, reason: 'VALIDATION_FAILED' };
    return {
      ok: true,
      value: { tipo: 'TEMPORAL', duracionDias: days, motivo: motivo.value },
    };
  }
  if (body.tipo === 'BLOQUEO') {
    if (!onlyKeys(body, ['tipo', 'motivo']) || !Object.hasOwn(body, 'motivo'))
      return { ok: false, reason: 'INVALID_REQUEST' };
    const motivo = reason(body.motivo);
    if (!motivo.ok) return motivo;
    return { ok: true, value: { tipo: 'BLOQUEO', motivo: motivo.value } };
  }
  return { ok: false, reason: 'INVALID_REQUEST' };
}

export interface ReasonFields {
  motivo: string;
}

/** ReasonInput: only `motivo`. */
export function parseReasonInput(body: unknown): AdminParsed<ReasonFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['motivo']) ||
    !Object.hasOwn(body, 'motivo')
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  if (!motivo.ok) return motivo;
  return { ok: true, value: { motivo: motivo.value } };
}

export interface CaseResolutionFields {
  resultado: 'DESCARTADO' | 'CORREGIDO';
  motivo: string;
  correccionesIds: string[];
}

/** CaseResolutionInput: CORREGIDO needs references, DESCARTADO must carry none. */
export function parseCaseResolution(
  body: unknown,
): AdminParsed<CaseResolutionFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['resultado', 'motivo', 'correccionesIds']) ||
    !Object.hasOwn(body, 'resultado') ||
    !Object.hasOwn(body, 'motivo') ||
    !Object.hasOwn(body, 'correccionesIds') ||
    (body.resultado !== 'DESCARTADO' && body.resultado !== 'CORREGIDO') ||
    !Array.isArray(body.correccionesIds) ||
    body.correccionesIds.length > 20 ||
    body.correccionesIds.some(
      (id) => typeof id !== 'string' || !UUID_PATTERN.test(id),
    )
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  if (!motivo.ok) return motivo;
  const ids = (body.correccionesIds as string[]).map((id) => id.toLowerCase());
  if (
    new Set(ids).size !== ids.length ||
    (body.resultado === 'CORREGIDO' && ids.length === 0) ||
    (body.resultado === 'DESCARTADO' && ids.length > 0)
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      resultado: body.resultado,
      motivo: motivo.value,
      correccionesIds: ids,
    },
  };
}
