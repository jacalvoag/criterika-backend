import type { Pool } from 'pg';

/** Session advisory lock spans external calls WITHOUT keeping a SQL transaction open. */
export async function withMaintenanceLease<T>(
  pool: Pool,
  work: () => Promise<T>,
): Promise<T | { status: 'busy'; partial: true; failures: string[] }> {
  const client = await pool.connect();
  let locked = false;
  let discard = false;
  try {
    locked =
      (
        await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock(763151,2006) AS locked',
        )
      ).rows[0]?.locked === true;
    if (!locked) return { status: 'busy', partial: true, failures: [] };
    return await work();
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(763151,2006)');
    } catch {
      discard = true;
      // Destroying the connection releases its session lock; preserve any work error.
    } finally {
      client.release(discard);
    }
  }
}
