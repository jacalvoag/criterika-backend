import type { PoolClient } from 'pg';
import { MARK_HASH_OF_COLUMNS } from '../../../database/idempotency-marks.js';
import { MAX_SESSION_LIFETIME_MS } from '../../security/session-lifetimes.js';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

const MAX_BATCH = 500;
/** Matches the CHECK of the mark table. */
export const MAX_MARK_RETENTION_MS = 30 * 24 * 3_600_000;
/**
 * An authenticated mark can only be forgotten once its session can no longer
 * present the key: never before the longest session lifetime.
 */
export const MIN_MARK_RETENTION_MS = MAX_SESSION_LIFETIME_MS;

function assertBatch(at: Date, limit: number): void {
  if (
    !Number.isFinite(at.getTime()) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_BATCH
  )
    throw new PersistenceInvariantError();
}

/**
 * Retires expired idempotency rows. The row, and with it the encrypted
 * response and the references to account and session, is replaced by a minimal
 * mark that has no foreign key, so it neither revives the key nor blocks
 * deleting a session or an account. Marks are protected data with their own
 * short retention.
 */
export class PostgresIdempotencyRetentionRepository {
  /**
   * Moves expired rows into marks in one statement, so the mark and the
   * deletion commit together. `FOR UPDATE SKIP LOCKED` leaves a row a claim is
   * holding for the next cycle; a claim that loses the race sees the mark.
   * Covers every route, including the registration store.
   */
  async retireExpired(
    tx: PoolClient,
    now: Date,
    limit: number,
    markRetentionMs: number,
  ): Promise<number> {
    assertBatch(now, limit);
    if (
      !Number.isInteger(markRetentionMs) ||
      markRetentionMs < MIN_MARK_RETENTION_MS ||
      markRetentionMs > MAX_MARK_RETENTION_MS
    )
      throw new PersistenceInvariantError();
    const keepUntil = new Date(now.getTime() + markRetentionMs);
    const { rowCount } = await tx.query(
      `WITH due AS (
         SELECT * FROM criterika.controles_idempotencia
         WHERE expira_en <= $1
         ORDER BY expira_en, id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ), marked AS (
         INSERT INTO criterika.marcas_idempotencia_vencida
           (marca_hash, huella_solicitud, sujeto_hash, publica, creada_en, conservar_hasta, solicitud_vencio_en, clave_version7)
         SELECT ${MARK_HASH_OF_COLUMNS}, c.huella_solicitud,
                CASE WHEN c.cuenta_id IS NULL THEN NULL
                     ELSE sha256(convert_to(c.cuenta_id::text, 'UTF8')) END,
                c.ambito_publico,
                $1, CASE WHEN c.ambito_publico THEN NULL ELSE $3::timestamptz END, c.expira_en, substring(c.clave::text,15,1)='7'
         FROM due c
         ON CONFLICT (marca_hash) DO NOTHING
       )
       DELETE FROM criterika.controles_idempotencia d USING due WHERE d.id = due.id`,
      [now, limit, keepUntil],
    );
    return rowCount ?? 0;
  }

  /**
   * Deletes authenticated marks past their own retention. Public marks are
   * never selected: nothing yet proves that forgetting one cannot let a retired
   * intention be accepted as new.
   */
  async purgeExpiredMarks(
    tx: PoolClient,
    now: Date,
    limit: number,
  ): Promise<number> {
    assertBatch(now, limit);
    const { rowCount } = await tx.query(
      `WITH due AS (
         SELECT marca_hash FROM criterika.marcas_idempotencia_vencida
         WHERE (NOT publica AND conservar_hasta <= $1)
            OR (publica AND solicitud_vencio_en + interval '30 days' <= $1
              AND (clave_version7 OR EXISTS (SELECT 1 FROM control_sql.protocolo_idempotencia p WHERE p.unico AND p.legado_hasta <= $1)))
         ORDER BY conservar_hasta, marca_hash
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM criterika.marcas_idempotencia_vencida m
       USING due WHERE m.marca_hash = due.marca_hash`,
      [now, limit],
    );
    return rowCount ?? 0;
  }

  /**
   * Marks of an account being cancelled. Rows still alive are deleted by the
   * cancellation itself; this removes the already retired ones.
   */
  async deleteMarksOfAccount(
    tx: PoolClient,
    accountId: string,
  ): Promise<number> {
    const { rowCount } = await tx.query(
      `DELETE FROM criterika.marcas_idempotencia_vencida
       WHERE sujeto_hash = sha256(convert_to($1::uuid::text, 'UTF8'))`,
      [accountId],
    );
    return rowCount ?? 0;
  }
}
