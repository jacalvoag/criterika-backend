import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

/** SQL only. Password comparison and the policy for sensitive operations belong to auth. */
@Injectable()
export class PostgresSessionIdentityRepository {
  /** Internal credential of an already authenticated account of any role; never return it through HTTP. */
  async readCredential(
    tx: PoolClient,
    accountId: string,
  ): Promise<string | null> {
    const { rows } = await tx.query<{ hash: string }>(
      `SELECT contrasena_hash AS hash FROM criterika.cuentas WHERE id=$1 AND situacion_operativa='HABILITADA'`,
      [accountId],
    );
    return rows[0]?.hash ?? null;
  }

  /**
   * Marks the identity of one active session as confirmed. The account and the
   * session are locked in the shared order, and the credential that was
   * actually verified must still be the stored one.
   */
  async confirm(
    tx: PoolClient,
    accountId: string,
    sessionId: string,
    verifiedHash: string,
    at: Date,
    clock: () => Date = () => at,
  ): Promise<boolean> {
    if (!Number.isFinite(at.getTime()))
      throw new PersistenceInvariantError('Instante de confirmación inválido.');
    const account = await tx.query<{ hash: string }>(
      `SELECT contrasena_hash AS hash FROM criterika.cuentas
      WHERE id=$1 AND situacion_operativa='HABILITADA' FOR UPDATE`,
      [accountId],
    );
    if (account.rows[0]?.hash !== verifiedHash) return false;
    const confirmedAt = clock();
    if (!Number.isFinite(confirmedAt.getTime()))
      throw new PersistenceInvariantError('Instante de confirmación inválido.');
    const { rowCount } = await tx.query(
      `UPDATE criterika.sesiones SET identidad_confirmada_en=$3
      WHERE id=$1 AND cuenta_id=$2 AND revocada_en IS NULL AND creada_en<=$3 AND expira_en>$3`,
      [sessionId, accountId, confirmedAt],
    );
    return rowCount === 1;
  }
}
