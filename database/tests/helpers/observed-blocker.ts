import type { Pool } from 'pg';
/** Observe a real lock edge; wall time is only a failure bound, never the synchronization signal. */
export async function waitForBlockedBy(pool: Pool, blockerPid: number) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (
      (
        await pool.query<{ waiting: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))) AS waiting',
          [blockerPid],
        )
      ).rows[0]?.waiting
    )
      return;
    await pool.query('SELECT pg_sleep(0.01)');
  }
  throw new Error('EXPECTED_LOCK_WAIT_NOT_OBSERVED');
}
