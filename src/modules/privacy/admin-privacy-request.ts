import {
  isRegistrationMailbox,
  normalizeRegistrationEmail,
} from '../auth/registration-email.js';
import { parseSessionLimit } from '../auth/player-session-management.js';
import { onlyKeys, reason } from '../accounts/admin-player-request.js';
import {
  codePoints,
  isPlainObject,
  UUID_PATTERN,
} from '../security/admin-request.js';
import type { AdminParsed } from '../security/admin-request.js';

export const ADMIN_PRIVACY_QUERY_FIELDS = [
  'cursor',
  'limit',
  'estado',
  'tipo',
] as const;

export const PRIVACY_STATES = [
  'RECIBIDA',
  'VERIFICANDO_IDENTIDAD',
  'EN_REVISION',
  'RESUELTA',
  'EN_EJECUCION',
  'COMPLETADA',
] as const;
export const PRIVACY_TYPES = [
  'ACCESO',
  'RECTIFICACION',
  'CANCELACION',
  'OPOSICION',
  'REVOCACION',
] as const;
export type PrivacyState = (typeof PRIVACY_STATES)[number];
export type PrivacyType = (typeof PRIVACY_TYPES)[number];

export interface PrivacyQuery {
  limit: number;
  cursor: string | undefined;
  estado: PrivacyState | undefined;
  tipo: PrivacyType | undefined;
}

export function parsePrivacyQuery(
  query: Record<string, unknown>,
): AdminParsed<PrivacyQuery> {
  const limit = parseSessionLimit(query.limit);
  const { estado, tipo } = query;
  if (
    !limit.ok ||
    (estado !== undefined &&
      !PRIVACY_STATES.includes(estado as PrivacyState)) ||
    (tipo !== undefined && !PRIVACY_TYPES.includes(tipo as PrivacyType))
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      limit: limit.value,
      cursor: typeof query.cursor === 'string' ? query.cursor : undefined,
      estado: estado as PrivacyState | undefined,
      tipo: tipo as PrivacyType | undefined,
    },
  };
}

/** Field names of the profile the contract allows to correct, and where they live. */
export const CORRECTION_COLUMNS = {
  NOMBRE: 'nombre',
  APELLIDOS: 'apellidos',
  FECHA_NACIMIENTO: 'fecha_nacimiento',
  CORREO: 'correo',
} as const;
export type CorrectionField = keyof typeof CORRECTION_COLUMNS;
export interface Correction {
  campo: CorrectionField;
  valor: string;
}

/** The new address, in the normal form the account stores; the contract limits it to 254 characters. */
function mailbox(value: string): AdminParsed<string> {
  const email = normalizeRegistrationEmail(value);
  return isRegistrationMailbox(email)
    ? { ok: true, value: email }
    : { ok: false, reason: 'VALIDATION_FAILED' };
}

/** Text of 1..max code points with no NUL and not blank. Nothing is trimmed. */
function text(value: unknown, max: number): AdminParsed<string> {
  if (typeof value !== 'string')
    return { ok: false, reason: 'INVALID_REQUEST' };
  if (
    value.includes('\0') ||
    value.trim().length === 0 ||
    codePoints(value) > max
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return { ok: true, value };
}

export interface IdentityCheckFields {
  resultado: 'VERIFICADA' | 'REQUIERE_EVIDENCIA' | 'NO_ACREDITADA';
  motivo: string;
  evidenciasMediaIds: string[];
}

/** IdentityCheckInput: the three fields are required, evidence is unique and at most five. */
export function parseIdentityCheck(
  body: unknown,
): AdminParsed<IdentityCheckFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['resultado', 'motivo', 'evidenciasMediaIds']) ||
    !Object.hasOwn(body, 'resultado') ||
    !Object.hasOwn(body, 'motivo') ||
    !Object.hasOwn(body, 'evidenciasMediaIds') ||
    !['VERIFICADA', 'REQUIERE_EVIDENCIA', 'NO_ACREDITADA'].includes(
      body.resultado as string,
    ) ||
    !Array.isArray(body.evidenciasMediaIds) ||
    body.evidenciasMediaIds.length > 5 ||
    body.evidenciasMediaIds.some(
      (id) => typeof id !== 'string' || !UUID_PATTERN.test(id),
    )
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  if (!motivo.ok) return motivo;
  const ids = (body.evidenciasMediaIds as string[]).map((id) =>
    id.toLowerCase(),
  );
  if (new Set(ids).size !== ids.length)
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      resultado: body.resultado as IdentityCheckFields['resultado'],
      motivo: motivo.value,
      evidenciasMediaIds: ids,
    },
  };
}

export interface MessageFields {
  mensaje: string;
}

export function parseMessage(body: unknown): AdminParsed<MessageFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['mensaje']) ||
    !Object.hasOwn(body, 'mensaje')
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const mensaje = text(body.mensaje, 2000);
  if (!mensaje.ok) return mensaje;
  return { ok: true, value: { mensaje: mensaje.value } };
}

export interface ExtensionFields {
  fase: 'RESPUESTA' | 'EJECUCION';
  motivo: string;
}

export function parseExtension(body: unknown): AdminParsed<ExtensionFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, ['fase', 'motivo']) ||
    !Object.hasOwn(body, 'fase') ||
    !Object.hasOwn(body, 'motivo') ||
    (body.fase !== 'RESPUESTA' && body.fase !== 'EJECUCION')
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = reason(body.motivo);
  if (!motivo.ok) return motivo;
  return { ok: true, value: { fase: body.fase, motivo: motivo.value } };
}

export interface ResolutionFields {
  resultado: 'PROCEDENTE' | 'PARCIAL' | 'IMPROCEDENTE';
  motivo: string;
  fundamento: string;
  rectificacionesAprobadas: Correction[];
  finalidadesAfectadasIds: string[];
  bloqueoHasta: Date | null;
  datosConservados: string[];
}

const RESOLUTION_KEYS = [
  'resultado',
  'motivo',
  'fundamento',
  'rectificacionesAprobadas',
  'finalidadesAfectadasIds',
  'bloqueoHasta',
  'datosConservados',
] as const;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** A civil date `YYYY-MM-DD` that exists. */
export function isCivilDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/**
 * PrivacyResolution. Shape problems are 400; a value outside its contract
 * (length, duplicate, impossible date, unsupported correction) is 422. A
 * correction of the email is not applied by this API: the confirmation of the
 * new address is a player flow of its own, so it is refused as a validation.
 */
export function parseResolution(body: unknown): AdminParsed<ResolutionFields> {
  if (
    !isPlainObject(body) ||
    !onlyKeys(body, RESOLUTION_KEYS) ||
    ![
      'resultado',
      'motivo',
      'fundamento',
      'bloqueoHasta',
      'datosConservados',
    ].every((key) => Object.hasOwn(body, key)) ||
    !['PROCEDENTE', 'PARCIAL', 'IMPROCEDENTE'].includes(
      body.resultado as string,
    )
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  const motivo = text(body.motivo, 2000);
  const fundamento = text(body.fundamento, 2000);
  if (!motivo.ok) return motivo;
  if (!fundamento.ok) return fundamento;

  const rawCorrections = body.rectificacionesAprobadas ?? [];
  const rawPurposes = body.finalidadesAfectadasIds ?? [];
  if (
    !Array.isArray(rawCorrections) ||
    !Array.isArray(rawPurposes) ||
    !Array.isArray(body.datosConservados)
  )
    return { ok: false, reason: 'INVALID_REQUEST' };
  if (
    rawCorrections.length > 4 ||
    rawPurposes.length > 30 ||
    body.datosConservados.length > 30
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };

  const corrections: Correction[] = [];
  for (const item of rawCorrections as unknown[]) {
    if (
      !isPlainObject(item) ||
      !onlyKeys(item, ['campo', 'valor']) ||
      typeof item.campo !== 'string' ||
      typeof item.valor !== 'string'
    )
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (!Object.hasOwn(CORRECTION_COLUMNS, item.campo))
      return { ok: false, reason: 'VALIDATION_FAILED' };
    const field = item.campo as CorrectionField;
    const valor =
      field === 'FECHA_NACIMIENTO'
        ? isCivilDate(item.valor)
          ? ({ ok: true, value: item.valor } as const)
          : ({ ok: false, reason: 'VALIDATION_FAILED' } as const)
        : field === 'CORREO'
          ? mailbox(item.valor)
          : text(item.valor, 120);
    if (!valor.ok) return valor;
    corrections.push({ campo: field, valor: valor.value });
  }
  if (new Set(corrections.map((c) => c.campo)).size !== corrections.length)
    return { ok: false, reason: 'VALIDATION_FAILED' };

  const purposes: string[] = [];
  for (const item of rawPurposes as unknown[]) {
    if (typeof item !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (item.length < 3 || item.length > 64)
      return { ok: false, reason: 'VALIDATION_FAILED' };
    purposes.push(item);
  }
  if (new Set(purposes).size !== purposes.length)
    return { ok: false, reason: 'VALIDATION_FAILED' };

  const kept: string[] = [];
  for (const item of body.datosConservados as unknown[]) {
    const entry = text(item, 300);
    if (!entry.ok) return entry;
    kept.push(entry.value);
  }

  let until: Date | null = null;
  if (body.bloqueoHasta !== null) {
    if (typeof body.bloqueoHasta !== 'string')
      return { ok: false, reason: 'INVALID_REQUEST' };
    if (!INSTANT.test(body.bloqueoHasta))
      return { ok: false, reason: 'VALIDATION_FAILED' };
    until = new Date(body.bloqueoHasta);
    if (Number.isNaN(until.getTime()))
      return { ok: false, reason: 'VALIDATION_FAILED' };
  }
  // A hold needs both a date and the minimum data it keeps, or neither.
  if ((until === null) !== (kept.length === 0))
    return { ok: false, reason: 'VALIDATION_FAILED' };

  const resultado = body.resultado as ResolutionFields['resultado'];
  if (
    resultado === 'IMPROCEDENTE' &&
    (corrections.length > 0 || purposes.length > 0)
  )
    return { ok: false, reason: 'VALIDATION_FAILED' };
  return {
    ok: true,
    value: {
      resultado,
      motivo: motivo.value,
      fundamento: fundamento.value,
      rectificacionesAprobadas: corrections,
      finalidadesAfectadasIds: purposes,
      bloqueoHasta: until,
      datosConservados: kept,
    },
  };
}
