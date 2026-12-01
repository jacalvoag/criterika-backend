import type { PoolClient } from 'pg';

export type SecurityMailPurpose =
  | 'RECUPERACION'
  | 'LOGIN_ADMIN'
  | 'RECTIFICACION_CORREO';

/** Session advisory lease is held by the worker, without an open SQL transaction during SMTP. */
export class PostgresSecurityMailRepository {
  async candidates(
    client: PoolClient,
    limit: number,
  ): Promise<{ id: string; accountId: string }[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('Límite de envíos inválido.');
    const { rows } = await client.query<{ id: string; cuenta_id: string }>(
      `SELECT d.id,d.cuenta_id FROM criterika.desafios_verificacion d
       WHERE d.finalidad IN ('RECUPERACION','LOGIN_ADMIN','RECTIFICACION_CORREO') AND d.cuenta_id IS NOT NULL
       AND d.estado_envio IN ('PENDIENTE','ERROR') AND d.mensaje_envio_cifrado IS NOT NULL
       AND d.usado_en IS NULL ORDER BY d.creado_en,d.id LIMIT $1`,
      [limit],
    );
    return rows.map((r) => ({ id: r.id, accountId: r.cuenta_id }));
  }

  /** Drops the sealed mail of anything already used or expired before loading. */
  async load(client: PoolClient, id: string, at: Date) {
    await client.query(
      `UPDATE criterika.desafios_verificacion SET mensaje_envio_cifrado=NULL
       WHERE id=$1 AND finalidad IN ('RECUPERACION','LOGIN_ADMIN','RECTIFICACION_CORREO') AND (usado_en IS NOT NULL OR expira_en<=$2)`,
      [id, at],
    );
    const { rows } = await client.query<{
      id: string;
      finalidad: SecurityMailPurpose;
      correo_destino: string;
      mensaje_envio_cifrado: Buffer;
      expira_en: Date;
    }>(
      `SELECT d.id,d.finalidad,d.correo_destino,d.mensaje_envio_cifrado,d.expira_en
       FROM criterika.desafios_verificacion d JOIN criterika.cuentas c ON c.id=d.cuenta_id
       WHERE d.id=$1 AND d.finalidad IN ('RECUPERACION','LOGIN_ADMIN','RECTIFICACION_CORREO') AND d.usado_en IS NULL
       AND d.intentos_fallidos<5 AND d.expira_en>$2 AND c.situacion_operativa='HABILITADA'
       AND d.estado_envio IN ('PENDIENTE','ERROR') AND d.mensaje_envio_cifrado IS NOT NULL`,
      [id, at],
    );
    return rows[0] ?? null;
  }

  async sent(client: PoolClient, id: string): Promise<void> {
    await client.query(
      `UPDATE criterika.desafios_verificacion SET estado_envio='ENVIADO',mensaje_envio_cifrado=NULL
       WHERE id=$1 AND finalidad IN ('RECUPERACION','LOGIN_ADMIN','RECTIFICACION_CORREO')`,
      [id],
    );
  }

  async failed(client: PoolClient, id: string): Promise<void> {
    await client.query(
      `UPDATE criterika.desafios_verificacion SET estado_envio='ERROR'
       WHERE id=$1 AND finalidad IN ('RECUPERACION','LOGIN_ADMIN','RECTIFICACION_CORREO') AND mensaje_envio_cifrado IS NOT NULL`,
      [id],
    );
  }
}
