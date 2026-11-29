import type { PoolClient } from 'pg';
/** Shared short SQL gate. Suppression is restricted by the database maintenance-role check. */
export async function retentionGate(tx: PoolClient) {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0))",
  );
  await tx.query("SELECT set_config('criterika.purga','true',true)");
}
