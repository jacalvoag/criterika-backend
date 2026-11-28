import type { PoolClient } from 'pg';
import { AdminProvisionError } from './admin-roster.js';

export interface BootstrapAdminAccount {
  id: string;
  email: string;
  passwordHash: string;
  confirmed: boolean;
}

async function maintenance(tx: PoolClient) {
  const { rows } = await tx.query<{ allowed: boolean }>(`SELECT
    criterika.es_mantenimiento() AND current_setting('criterika.actor_tipo',true)='MANTENIMIENTO' AS allowed`);
  if (!rows[0]?.allowed)
    throw new AdminProvisionError('OPERATOR_ROLE_REQUIRED');
}

/** Only the offline maintainer calls this repository after proving mailbox possession. */
export class BootstrapAdminEmailRepository {
  async find(
    tx: PoolClient,
    email: string,
  ): Promise<BootstrapAdminAccount | null> {
    await maintenance(tx);
    const { rows } = await tx.query<BootstrapAdminAccount>(
      `SELECT id,
      correo_normalizado AS email,contrasena_hash AS "passwordHash",
      correo_confirmado_en IS NOT NULL AS confirmed
      FROM criterika.cuentas WHERE correo_normalizado=$1 AND rol='ADMINISTRADOR'
      AND situacion_operativa='HABILITADA'`,
      [email],
    );
    return rows[0] ?? null;
  }

  async confirm(
    tx: PoolClient,
    observed: BootstrapAdminAccount,
    proofValid: () => boolean,
  ) {
    await maintenance(tx);
    const { rows } = await tx.query<{ id: string; confirmedAt: Date | null }>(
      `SELECT id,
      correo_confirmado_en AS "confirmedAt" FROM criterika.cuentas
      WHERE id=$1 AND correo_normalizado=$2 AND contrasena_hash=$3
      AND rol='ADMINISTRADOR' AND situacion_operativa='HABILITADA' FOR UPDATE`,
      [observed.id, observed.email, observed.passwordHash],
    );
    if (!rows[0]) throw new AdminProvisionError('ADMIN_ACCOUNT_CHANGED');
    if (!proofValid())
      throw new AdminProvisionError('ADMIN_EMAIL_CODE_EXPIRED');
    if (rows[0].confirmedAt)
      return {
        status: 'already_confirmed' as const,
        id: observed.id,
        emailConfirmed: true as const,
      };
    await tx.query(
      `UPDATE criterika.cuentas SET correo_confirmado_en=clock_timestamp(),
      version=version+1 WHERE id=$1`,
      [observed.id],
    );
    if (!proofValid())
      throw new AdminProvisionError('ADMIN_EMAIL_CODE_EXPIRED');
    return {
      status: 'confirmed' as const,
      id: observed.id,
      emailConfirmed: true as const,
    };
  }
}
