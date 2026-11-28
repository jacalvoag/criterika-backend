import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';

export interface AdminIdentity {
  id: string;
  nombre: string;
}

/** Public identity of an enabled administrator (contract AdminIdentity); never credentials. */
@Injectable()
export class PostgresAdminIdentityRepository {
  async findEnabled(
    tx: PoolClient,
    accountId: string,
  ): Promise<AdminIdentity | null> {
    const { rows } = await tx.query<AdminIdentity>(
      `SELECT id,nombre FROM criterika.cuentas
       WHERE id=$1 AND rol='ADMINISTRADOR' AND situacion_operativa='HABILITADA'`,
      [accountId],
    );
    return rows[0] ?? null;
  }
}
