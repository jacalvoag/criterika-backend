import { parseSessionLimit } from '../auth/player-session-management.js';
import {
  UUID_PATTERN,
  codePoints,
  isPlainObject,
  type AdminParsed,
} from '../security/admin-request.js';
import type { AccountStatus } from './player-account-access.js';

export const ADMIN_PLAYER_QUERY_FIELDS = [
  'cursor',
  'limit',
  'q',
  'estado',
] as const;
export const ADMIN_PLAYER_PAGE_FIELDS = ['cursor', 'limit'] as const;
const STATES: readonly string[] = [
  'ACTIVA',
  'SUSPENDIDA',
  'BLOQUEADA',
  'RESTRINGIDA',
  'CANCELACION_EN_PROCESO',
];
export const MAX_GEM_ADJUSTMENT = 100_000;
export const MAX_LIFE_ADJUSTMENT = 5;

export interface AdminPlayerQuery {
  limit: number;
  cursor: string | undefined;
  q: string | undefined;
  estado: AccountStatus | undefined;
}

/** Unknown or repeated parameters are 400 before this runs; a value out of range is 422. */
export function parseAdminPlayerQuery(
  query: Record<string, unknown>,
): AdminParsed<AdminPlayerQuery> {
  const limit = parseSessionLimit(query.limit);
  const q = query.q;
  const estado = query.estado;
  if (
    !limit.ok ||
    (q !== undefined &&
      (typeof q !== 'string' ||
        q.length === 0 ||
        q.includes('\0') ||
        codePoints(q) > 120)) ||
    (estado !== undefined &&
      (typeof estado !== 'string' || !STATES.includes(estado)))
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      limit: limit.value,
      cursor: typeof query.cursor === 'string' ? query.cursor : undefined,
      q: q as string | undefined,
      estado: estado as AccountStatus | undefined,
    },
  };
}

export interface AdminPlayerPageQuery {
  limit: number;
  cursor: string | undefined;
}

export function parseAdminPlayerPage(
  query: Record<string, unknown>,
): AdminParsed<AdminPlayerPageQuery> {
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

/** Reason of the contract: 10 to 500 characters once trimmed, without NUL. */
export function reason(value: unknown): AdminParsed<string> {
  if (typeof value !== 'string')
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = value.trim();
  if (
    motivo.includes('\0') ||
    codePoints(motivo) < 10 ||
    codePoints(motivo) > 500
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return { ok: true, value: motivo };
}

/** A UUID reference, or null when the contract allows it to be absent. */
export function reference(
  body: Record<string, unknown>,
  name: string,
): AdminParsed<string | null> {
  const value = body[name];
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string' || !UUID_PATTERN.test(value))
    return { ok: false, reason: 'INVALID_REQUEST' };
  return { ok: true, value: value.toLowerCase() };
}

export function onlyKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
) {
  return Object.keys(body).every((key) => allowed.includes(key));
}

export interface SensitiveAccessFields {
  motivo: string;
  solicitudPrivacidadId: string | null;
}

/** SensitiveAccessInput: both fields are required; the request may be null. */
export function parseSensitiveAccess(
  body: unknown,
): AdminParsed<SensitiveAccessFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['motivo', 'solicitudPrivacidadId']) ||
    !Object.hasOwn(body, 'motivo') ||
    !Object.hasOwn(body, 'solicitudPrivacidadId')
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  const solicitud = reference(body, 'solicitudPrivacidadId');
  if (!solicitud.ok) return solicitud;
  if (!motivo.ok) return motivo;
  return {
    ok: true,
    value: { motivo: motivo.value, solicitudPrivacidadId: solicitud.value },
  };
}

export interface LegalAcceptanceAccessFields extends SensitiveAccessFields {
  limit: number;
  cursor: string | undefined;
}

/** Pagination is in the body, so a reason or privacy reference never travels in the URL. */
export function parseLegalAcceptanceAccess(
  body: unknown,
): AdminParsed<LegalAcceptanceAccessFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['motivo', 'solicitudPrivacidadId', 'limit', 'cursor'])
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const access = parseSensitiveAccess({
    motivo: body.motivo,
    solicitudPrivacidadId: body.solicitudPrivacidadId,
  });
  if (!Object.hasOwn(body, 'solicitudPrivacidadId'))
    return { ok: false, reason: 'INVALID_REQUEST' };
  if (!access.ok) return access;
  const limit = body.limit === undefined ? 20 : body.limit;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  if (
    body.cursor !== undefined &&
    (typeof body.cursor !== 'string' ||
      body.cursor.length < 1 ||
      body.cursor.length > 512)
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  return {
    ok: true,
    value: {
      ...access.value,
      limit,
      cursor: body.cursor as string | undefined,
    },
  };
}

export interface AdjustmentFields {
  cantidad: number;
  motivo: string;
  casoRevisionId: string | null;
}

/** BalanceAdjustmentInput and LifeAdjustmentInput: they only differ in the range of `cantidad`. */
export function parseAdjustment(
  body: unknown,
  max: number,
): AdminParsed<AdjustmentFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['cantidad', 'motivo', 'casoRevisionId']) ||
    !Object.hasOwn(body, 'cantidad') ||
    !Object.hasOwn(body, 'motivo') ||
    typeof body.cantidad !== 'number' ||
    !Number.isSafeInteger(body.cantidad)
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  const caso = reference(body, 'casoRevisionId');
  if (!caso.ok) return caso;
  if (!motivo.ok) return motivo;
  if (body.cantidad === 0 || Math.abs(body.cantidad) > max)
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      cantidad: body.cantidad,
      motivo: motivo.value,
      casoRevisionId: caso.value,
    },
  };
}

export interface ProgressCorrectionFields {
  intentoAprobadoId: string;
  motivo: string;
}

/** ProgressCorrectionInput: both fields. */
export function parseProgressCorrection(
  body: unknown,
): AdminParsed<ProgressCorrectionFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['intentoAprobadoId', 'motivo']) ||
    typeof body.intentoAprobadoId !== 'string' ||
    !UUID_PATTERN.test(body.intentoAprobadoId)
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  if (!motivo.ok) return motivo;
  return {
    ok: true,
    value: {
      intentoAprobadoId: body.intentoAprobadoId.toLowerCase(),
      motivo: motivo.value,
    },
  };
}
