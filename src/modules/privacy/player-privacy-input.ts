/** Input of POST /me/privacy/requests and its messages (PrivacyRequestInput, PrivacyMessageInput). */
export const PRIVACY_TYPES = [
  'ACCESO',
  'RECTIFICACION',
  'CANCELACION',
  'OPOSICION',
  'REVOCACION',
] as const;
export type PrivacyType = (typeof PRIVACY_TYPES)[number];
export const PRIVACY_SCOPES = ['TODOS_MIS_DATOS', 'DATOS_ESPECIFICOS'] as const;
export type PrivacyScope = (typeof PRIVACY_SCOPES)[number];
export const CORRECTION_FIELDS = [
  'NOMBRE',
  'APELLIDOS',
  'FECHA_NACIMIENTO',
  'CORREO',
] as const;
export type CorrectionField = (typeof CORRECTION_FIELDS)[number];

export interface Correction {
  field: CorrectionField;
  value: string;
}
export interface PrivacyRequestInput {
  type: PrivacyType;
  scope: PrivacyScope;
  description: string;
  rectifications: Correction[];
  /** Sorted, so the same intention always has the same idempotency body. */
  purposes: string[];
}
export interface FieldError {
  path: string;
  code: string;
  message: string;
}
export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'INVALID_REQUEST' }
  | { ok: false; code: 'VALIDATION_FAILED'; errors: FieldError[] };

const REQUEST_FIELDS = [
  'tipo',
  'alcance',
  'descripcion',
  'rectificaciones',
  'finalidadesIds',
];
const MESSAGES: Record<string, string> = {
  UNKNOWN_FIELD: 'Campo no permitido.',
  REQUIRED: 'Campo obligatorio.',
  INVALID_VALUE: 'Valor no permitido.',
  LENGTH: 'Longitud fuera de rango.',
  DUPLICATE: 'Valor repetido.',
  NOT_ALLOWED: 'No aplica a este tipo de solicitud.',
  TOO_MANY: 'Demasiados elementos.',
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const oneOf = <T extends string>(
  list: readonly T[],
  value: unknown,
): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    date.getTime() <= Date.now()
  );
}

function correctionValue(field: CorrectionField, raw: string) {
  if (field === 'FECHA_NACIMIENTO')
    return isCalendarDate(raw) ? { value: raw } : { error: 'INVALID_VALUE' };
  if (field === 'CORREO')
    return raw.length <= 254 && EMAIL.test(raw)
      ? { value: raw }
      : { error: 'INVALID_VALUE' };
  const value = raw.trim();
  return value.length >= 1 && value.length <= 120
    ? { value }
    : { error: 'LENGTH' };
}

/**
 * Applies the schema and the business rules of the description: RECTIFICACION
 * needs corrections without repeated fields; purposes only identify the
 * treatment of OPOSICION/REVOCACION. The account and the dates are never input.
 */
export function parsePrivacyRequestInput(
  body: unknown,
): ParseResult<PrivacyRequestInput> {
  if (!isRecord(body)) return { ok: false, code: 'INVALID_REQUEST' };
  const errors: FieldError[] = [];
  const fail = (path: string, code: string) =>
    errors.push({ path, code, message: MESSAGES[code] });
  for (const key of Object.keys(body))
    if (!REQUEST_FIELDS.includes(key)) fail(key, 'UNKNOWN_FIELD');
  const { tipo, alcance, descripcion, rectificaciones, finalidadesIds } = body;
  if (!oneOf(PRIVACY_TYPES, tipo)) fail('tipo', 'INVALID_VALUE');
  if (!oneOf(PRIVACY_SCOPES, alcance)) fail('alcance', 'INVALID_VALUE');
  const description = typeof descripcion === 'string' ? descripcion.trim() : '';
  if (
    typeof descripcion !== 'string' ||
    description.length < 10 ||
    descripcion.length > 2000
  )
    fail('descripcion', 'LENGTH');

  const rectifications: Correction[] = [];
  if (rectificaciones !== undefined) {
    if (!Array.isArray(rectificaciones))
      fail('rectificaciones', 'INVALID_VALUE');
    else if (rectificaciones.length > 4) fail('rectificaciones', 'TOO_MANY');
    else
      rectificaciones.forEach((item: unknown, index) => {
        const path = `rectificaciones[${index}]`;
        if (
          !isRecord(item) ||
          Object.keys(item).sort().join() !== 'campo,valor' ||
          typeof item.valor !== 'string'
        )
          return fail(path, 'INVALID_VALUE');
        if (!oneOf(CORRECTION_FIELDS, item.campo))
          return fail(`${path}.campo`, 'INVALID_VALUE');
        if (rectifications.some((c) => c.field === item.campo))
          return fail(`${path}.campo`, 'DUPLICATE');
        const parsed = correctionValue(item.campo, item.valor);
        if ('error' in parsed) {
          fail(`${path}.valor`, parsed.error!);
          // Still counts for duplicate detection of the next items.
          rectifications.push({ field: item.campo, value: '' });
          return;
        }
        rectifications.push({ field: item.campo, value: parsed.value });
      });
  }

  const purposes: string[] = [];
  if (finalidadesIds !== undefined) {
    if (!Array.isArray(finalidadesIds)) fail('finalidadesIds', 'INVALID_VALUE');
    else if (finalidadesIds.length > 30) fail('finalidadesIds', 'TOO_MANY');
    else {
      finalidadesIds.forEach((id: unknown, index) => {
        if (typeof id !== 'string' || id.length < 3 || id.length > 64)
          fail(`finalidadesIds[${index}]`, 'LENGTH');
        else purposes.push(id);
      });
      if (new Set(purposes).size !== purposes.length)
        fail('finalidadesIds', 'DUPLICATE');
    }
  }

  if (tipo === 'RECTIFICACION' && rectificaciones === undefined)
    fail('rectificaciones', 'REQUIRED');
  if (
    tipo === 'RECTIFICACION' &&
    Array.isArray(rectificaciones) &&
    rectificaciones.length === 0
  )
    fail('rectificaciones', 'REQUIRED');
  if (
    oneOf(PRIVACY_TYPES, tipo) &&
    tipo !== 'RECTIFICACION' &&
    Array.isArray(rectificaciones) &&
    rectificaciones.length > 0
  )
    fail('rectificaciones', 'NOT_ALLOWED');
  if (
    oneOf(PRIVACY_TYPES, tipo) &&
    tipo !== 'OPOSICION' &&
    tipo !== 'REVOCACION' &&
    Array.isArray(finalidadesIds) &&
    finalidadesIds.length > 0
  )
    fail('finalidadesIds', 'NOT_ALLOWED');

  if (errors.length) return { ok: false, code: 'VALIDATION_FAILED', errors };
  return {
    ok: true,
    value: {
      type: tipo as PrivacyType,
      scope: alcance as PrivacyScope,
      description,
      rectifications,
      purposes: [...purposes].sort(),
    },
  };
}

export function parsePrivacyMessageInput(body: unknown): ParseResult<string> {
  if (!isRecord(body)) return { ok: false, code: 'INVALID_REQUEST' };
  const errors: FieldError[] = [];
  for (const key of Object.keys(body))
    if (key !== 'mensaje')
      errors.push({
        path: key,
        code: 'UNKNOWN_FIELD',
        message: MESSAGES.UNKNOWN_FIELD,
      });
  const raw = body.mensaje;
  const message = typeof raw === 'string' ? raw.trim() : '';
  if (typeof raw !== 'string' || message.length < 1 || raw.length > 2000)
    errors.push({ path: 'mensaje', code: 'LENGTH', message: MESSAGES.LENGTH });
  return errors.length
    ? { ok: false, code: 'VALIDATION_FAILED', errors }
    : { ok: true, value: message };
}

/** Body of POST /me/deletion-requests: only the explicit confirmation, always true. */
export function parseDeletionInput(body: unknown): ParseResult<true> {
  if (!isRecord(body)) return { ok: false, code: 'INVALID_REQUEST' };
  const errors: FieldError[] = [];
  for (const key of Object.keys(body))
    if (key !== 'confirmarEliminacion')
      errors.push({
        path: key,
        code: 'UNKNOWN_FIELD',
        message: MESSAGES['UNKNOWN_FIELD'],
      });
  if (!('confirmarEliminacion' in body))
    errors.push({
      path: 'confirmarEliminacion',
      code: 'REQUIRED',
      message: MESSAGES['REQUIRED'],
    });
  else if (body['confirmarEliminacion'] !== true)
    errors.push({
      path: 'confirmarEliminacion',
      code: 'INVALID_VALUE',
      message: MESSAGES['INVALID_VALUE'],
    });
  return errors.length
    ? { ok: false, code: 'VALIDATION_FAILED', errors }
    : { ok: true, value: true };
}
