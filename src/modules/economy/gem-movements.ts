/**
 * Gem movements page rules from the OpenAPI contract (GemMovement,
 * GemMovements, parameters Cursor and Limit, info "Paginación por cursor").
 */
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
const MAX_CURSOR_LENGTH = 512;
const CURSOR_VERSION = 1;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type GemMovementType =
  'RECOMPENSA_NIVEL' | 'COMPRA_VIDAS' | 'EVOLUCION' | 'AJUSTE_ADMIN';

/**
 * Public text per movement type. It never copies the private reason of an
 * administrative correction; the reference id is enough to relate it.
 */
const PUBLIC_DESCRIPTION: Record<GemMovementType, string> = {
  RECOMPENSA_NIVEL: 'Recompensa por aprobar un nivel',
  COMPRA_VIDAS: 'Compra de vidas',
  EVOLUCION: 'Compra de evolución',
  AJUSTE_ADMIN: 'Ajuste administrativo',
};

export interface StoredGemMovement {
  id: string;
  tipo: string;
  cantidad: number;
  saldoPosterior: number;
  creadoEn: Date;
  referenciaId: string | null;
}

/** Schema GemMovement. */
export interface GemMovementView {
  id: string;
  tipo: GemMovementType;
  cantidad: number;
  saldoPosterior: number;
  creadoEn: string;
  referenciaId: string | null;
  descripcion: string;
}

export type GemMovementResult =
  | { ok: true; movement: GemMovementView }
  | { ok: false; reason: 'UNKNOWN_TYPE' };

export function describeGemMovement(row: StoredGemMovement): GemMovementResult {
  if (!Object.hasOwn(PUBLIC_DESCRIPTION, row.tipo))
    return { ok: false, reason: 'UNKNOWN_TYPE' };
  const tipo = row.tipo as GemMovementType;
  return {
    ok: true,
    movement: {
      id: row.id,
      tipo,
      cantidad: row.cantidad,
      saldoPosterior: row.saldoPosterior,
      creadoEn: row.creadoEn.toISOString(),
      referenciaId: row.referenciaId,
      descripcion: PUBLIC_DESCRIPTION[tipo],
    },
  };
}

/** The cursor is opaque to the client: a versioned, base64url position. */
export function encodeMovementCursor(position: { movementId: string }): string {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, m: position.movementId }),
  ).toString('base64url');
}

export type CursorResult =
  | { ok: true; position: { movementId: string } | undefined }
  | { ok: false; reason: 'INVALID_CURSOR' };

export function decodeMovementCursor(cursor: unknown): CursorResult {
  if (cursor === undefined) return { ok: true, position: undefined };
  if (
    typeof cursor !== 'string' ||
    cursor.length === 0 ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  )
    return { ok: false, reason: 'INVALID_CURSOR' };
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join(',') === 'm,v' &&
      (value as { v: unknown }).v === CURSOR_VERSION &&
      typeof (value as { m: unknown }).m === 'string' &&
      UUID.test((value as { m: string }).m)
    )
      return {
        ok: true,
        position: { movementId: (value as { m: string }).m.toLowerCase() },
      };
  } catch {
    // Falls through to the invalid cursor result.
  }
  return { ok: false, reason: 'INVALID_CURSOR' };
}

export type LimitResult =
  { ok: true; limit: number } | { ok: false; reason: 'INVALID_LIMIT' };

/** Query value: absent means 20; otherwise a decimal integer from 1 to 100. */
export function parsePageLimit(limit: unknown): LimitResult {
  if (limit === undefined) return { ok: true, limit: DEFAULT_PAGE_LIMIT };
  if (typeof limit !== 'string' || !/^[1-9][0-9]{0,2}$/.test(limit))
    return { ok: false, reason: 'INVALID_LIMIT' };
  const value = Number(limit);
  return value <= MAX_PAGE_LIMIT
    ? { ok: true, limit: value }
    : { ok: false, reason: 'INVALID_LIMIT' };
}
