import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

const MAX_BATCH = 500;

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH)
    throw new PersistenceInvariantError();
}

function assertCutoff(cutoff: Date): void {
  if (!Number.isFinite(cutoff.getTime())) throw new PersistenceInvariantError();
}

/**
 * Sessions whose retention started at or before the cutoff. The start is the
 * earlier of expiry and revocation and never moves, so use cannot extend it.
 */
const INACTIVE = `(s.expira_en <= $1 OR s.revocada_en <= $1)`;
const REFERENCED = `EXISTS (SELECT 1 FROM criterika.controles_idempotencia i
  WHERE i.sesion_id = s.id)`;

/**
 * Deletes inactive sessions. The caller owns the transaction, the maintenance
 * context and the policy: `cutoff` already includes the retention period.
 */
export class PostgresSessionRetentionRepository {
  /**
   * Skips sessions still referenced by an idempotency mark (`RESTRICT`), which
   * are kept until those marks have their own rule. A later refresh with a
   * deleted session's verifier finds no candidate, so nothing is revived.
   */
  async purgeInactiveSessions(
    tx: PoolClient,
    cutoff: Date,
    limit: number,
  ): Promise<number> {
    assertCutoff(cutoff);
    assertLimit(limit);
    const { rowCount } = await tx.query(
      `WITH eligible AS (
         SELECT s.id FROM criterika.sesiones s
         WHERE ${INACTIVE} AND NOT ${REFERENCED}
         ORDER BY s.expira_en, s.id
         LIMIT $2
         FOR UPDATE OF s SKIP LOCKED
       )
       DELETE FROM criterika.sesiones d USING eligible e WHERE d.id = e.id`,
      [cutoff, limit],
    );
    return rowCount ?? 0;
  }

  /** Inactive sessions that cannot be deleted yet because of idempotency marks. */
  async countBlockedByIdempotency(
    tx: PoolClient,
    cutoff: Date,
  ): Promise<number> {
    assertCutoff(cutoff);
    const { rows } = await tx.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM criterika.sesiones s
       WHERE ${INACTIVE} AND ${REFERENCED}`,
      [cutoff],
    );
    return Number(rows[0]?.total ?? 0);
  }
}
