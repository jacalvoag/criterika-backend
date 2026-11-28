import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

const MAX_BATCH = 500;

/**
 * Drops expired encrypted responses. The row is kept on purpose: it is the
 * mark that stops an old key from repeating its effect, and permanent
 * retention of marks is neither approved nor decided here.
 */
export class PostgresIdempotencyRetentionRepository {
  /**
   * Clears `respuesta_cifrada` of rows whose own expiry has passed. Covers
   * every route, so it overlaps harmlessly with the registration worker.
   */
  async pruneExpiredResponses(
    tx: PoolClient,
    now: Date,
    limit: number,
  ): Promise<number> {
    if (
      !Number.isFinite(now.getTime()) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_BATCH
    )
      throw new PersistenceInvariantError();
    const { rowCount } = await tx.query(
      `WITH expired AS (
         SELECT id FROM criterika.controles_idempotencia
         WHERE expira_en <= $1 AND respuesta_cifrada IS NOT NULL
         ORDER BY expira_en, id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE criterika.controles_idempotencia c
       SET respuesta_cifrada = NULL
       FROM expired e WHERE c.id = e.id`,
      [now, limit],
    );
    return rowCount ?? 0;
  }
}
