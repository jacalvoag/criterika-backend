import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

export type RegistrationPurgeResult = {
  registrations: number;
  challenges: number;
  /** Registrations eligible but held by another command or by the mail worker. */
  skipped: number;
};

const MAX_BATCH = 500;

/**
 * Purposes whose challenges are removed on their own. REGISTRO challenges go
 * with their pending registration; privacy-request challenges wait for the
 * privacy flows, which are not implemented yet.
 */
const STANDALONE_PURPOSES = ['LOGIN_ADMIN', 'RECUPERACION'];

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH)
    throw new PersistenceInvariantError();
}

/**
 * Physical deletion of temporary registration data. Expiry and clearing of
 * encrypted payloads happen elsewhere; this repository only removes rows.
 * The caller owns the transaction, the maintenance context and the policy:
 * `cutoff` already includes any grace period.
 */
export class PostgresTemporaryDataPurgeRepository {
  /**
   * Deletes pending registrations expired at or before `cutoff`, with their
   * verification challenges. A registration is skipped, not waited for, when
   * the registration commands or the mail worker hold its advisory lock.
   */
  async purgeExpiredRegistrations(
    tx: PoolClient,
    cutoff: Date,
    limit: number,
  ): Promise<RegistrationPurgeResult> {
    assertLimit(limit);
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM criterika.registros_pendientes WHERE expira_en<=$1
      ORDER BY expira_en,id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [cutoff, limit],
    );
    const result: RegistrationPurgeResult = {
      registrations: 0,
      challenges: 0,
      skipped: 0,
    };
    for (const { id } of rows) {
      // Same key as registration commands and the mail worker; never wait for it.
      const lock = await tx.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_xact_lock(
          hashtextextended('criterika:registration-mail:' || $1::text,0)) AS locked`,
        [id],
      );
      if (!lock.rows[0]?.locked) {
        result.skipped += 1;
        continue;
      }
      // One statement: chained challenges are checked at statement end.
      const challenges = await tx.query(
        'DELETE FROM criterika.desafios_verificacion WHERE registro_id=$1',
        [id],
      );
      const registration = await tx.query(
        'DELETE FROM criterika.registros_pendientes WHERE id=$1',
        [id],
      );
      result.challenges += challenges.rowCount ?? 0;
      result.registrations += registration.rowCount ?? 0;
    }
    return result;
  }

  /**
   * Deletes administrator-login and recovery challenges that were used, or
   * expired, at or before `cutoff`. A challenge that another challenge still
   * references as parent is kept until its children are gone.
   */
  async purgeInvalidatedChallenges(
    tx: PoolClient,
    cutoff: Date,
    limit: number,
  ): Promise<number> {
    assertLimit(limit);
    const result = await tx.query(
      `WITH eligible AS (
        SELECT d.id FROM criterika.desafios_verificacion d
        WHERE d.finalidad=ANY($3::text[])
          AND ((d.usado_en IS NOT NULL AND d.usado_en<=$1) OR d.expira_en<=$1)
          AND NOT EXISTS (SELECT 1 FROM criterika.desafios_verificacion h
            WHERE h.desafio_padre_id=d.id)
        ORDER BY d.expira_en,d.id LIMIT $2 FOR UPDATE OF d SKIP LOCKED)
      DELETE FROM criterika.desafios_verificacion d USING eligible e
      WHERE d.id=e.id`,
      [cutoff, limit, STANDALONE_PURPOSES],
    );
    return result.rowCount ?? 0;
  }
}
