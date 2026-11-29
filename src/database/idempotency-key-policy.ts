import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from './persistence-values.js';

const DAY_MS = 86_400_000;
const UUID7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** UUIDv7 timestamp is untrusted input: both old and excessively future keys fail closed. */
export function keyTimeRejected(key: string, at: Date): boolean | null {
  if (!Number.isFinite(at.getTime())) throw new PersistenceInvariantError();
  if (!UUID7.test(key)) return null;
  const issued = parseInt(key.replaceAll('-', '').slice(0, 12), 16);
  return issued > at.getTime() + 60_000 || at.getTime() - issued >= DAY_MS;
}

/** Legacy acceptance ends once, at the persisted migration deadline, never on process restart. */
export async function idempotencyKeyExpired(
  tx: PoolClient,
  key: string,
  at: Date,
): Promise<boolean> {
  const rejected = keyTimeRejected(key, at);
  if (rejected !== null) return rejected;
  const { rows } = await tx.query<{ legado_hasta: Date }>(
    'SELECT legado_hasta FROM control_sql.protocolo_idempotencia WHERE unico',
  );
  if (
    !(rows[0]?.legado_hasta instanceof Date) ||
    !Number.isFinite(rows[0].legado_hasta.getTime())
  )
    throw new PersistenceInvariantError();
  return at >= rows[0].legado_hasta;
}
