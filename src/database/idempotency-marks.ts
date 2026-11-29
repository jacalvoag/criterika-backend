import type { PoolClient } from 'pg';

/**
 * Expression that identifies a retired idempotency key. It is computed in SQL
 * from the same columns the live row is unique on, so the purge (columns) and
 * the claim (parameters) cannot drift apart. Never a plain identifier: the
 * scope hash already protects account and session.
 */
export const MARK_HASH_OF_COLUMNS = `sha256(c.ambito_hash || convert_to(c.metodo || ':' || c.ruta_normalizada || ':' || c.clave::text, 'UTF8'))`;
const MARK_HASH_OF_PARAMS = `sha256($1::bytea || convert_to($2::text || ':' || $3::text || ':' || $4::text, 'UTF8'))`;

/** Fingerprint stored with a retired key, or `null` when none was retired. */
export async function findRetiredMark(
  client: PoolClient,
  scope: Buffer,
  metodo: string,
  ruta: string,
  clave: string,
): Promise<Buffer | null> {
  const { rows } = await client.query<{ huella_solicitud: Buffer }>(
    `SELECT huella_solicitud FROM criterika.marcas_idempotencia_vencida
     WHERE marca_hash = ${MARK_HASH_OF_PARAMS}`,
    [scope, metodo, ruta, clave],
  );
  return rows[0]?.huella_solicitud ?? null;
}
