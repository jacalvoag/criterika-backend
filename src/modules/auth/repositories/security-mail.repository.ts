import type { PoolClient } from 'pg';

export type SecurityMailPurpose =
  | 'RECUPERACION'
  | 'LOGIN_ADMIN'
  | 'ENTRADA_ARCO'
  | 'RECTIFICACION_CORREO';

/** Same ten minutes as the other one-use mail credentials. */
export const EMAIL_CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/**
 * Which rows the worker may send. Account codes need an enabled account. The
 * privacy intake code has no account. A rectified email confirmation belongs
 * to the case's account, whatever its operational situation, and carries no
 * sealed mail: the worker arms its token when it sends it.
 */
const SENDABLE = `(
  (d.finalidad IN ('RECUPERACION','LOGIN_ADMIN') AND d.cuenta_id IS NOT NULL AND d.mensaje_envio_cifrado IS NOT NULL)
  OR (d.finalidad='ENTRADA_ARCO' AND d.clase='CODIGO' AND d.mensaje_envio_cifrado IS NOT NULL)
  OR (d.finalidad='RECTIFICACION_CORREO' AND d.clase='CONFIRMACION_CORREO' AND d.cuenta_id IS NOT NULL))`;

/** Session advisory lease is held by the worker, without an open SQL transaction during SMTP. */
export class PostgresSecurityMailRepository {
  async candidates(
    client: PoolClient,
    limit: number,
  ): Promise<{ id: string; lockKey: string }[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('Límite de envíos inválido.');
    const { rows } = await client.query<{ id: string; lock_key: string }>(
      `SELECT d.id,COALESCE(d.cuenta_id::text,d.correo_destino) AS lock_key
       FROM criterika.desafios_verificacion d
       WHERE ${SENDABLE} AND d.estado_envio IN ('PENDIENTE','ERROR') AND d.usado_en IS NULL
       ORDER BY d.creado_en,d.id LIMIT $1`,
      [limit],
    );
    return rows.map((r) => ({ id: r.id, lockKey: r.lock_key }));
  }

  /** Drops the sealed mail of anything already used or expired before loading. */
  async load(client: PoolClient, id: string, at: Date) {
    await client.query(
      `UPDATE criterika.desafios_verificacion SET mensaje_envio_cifrado=NULL
       WHERE id=$1 AND mensaje_envio_cifrado IS NOT NULL
       AND finalidad IN ('RECUPERACION','LOGIN_ADMIN','ENTRADA_ARCO') AND (usado_en IS NOT NULL OR expira_en<=$2)`,
      [id, at],
    );
    const { rows } = await client.query<{
      id: string;
      finalidad: SecurityMailPurpose;
      correo_destino: string;
      mensaje_envio_cifrado: Buffer | null;
      expira_en: Date;
    }>(
      `SELECT d.id,d.finalidad,d.correo_destino,d.mensaje_envio_cifrado,d.expira_en
       FROM criterika.desafios_verificacion d LEFT JOIN criterika.cuentas c ON c.id=d.cuenta_id
       WHERE d.id=$1 AND ${SENDABLE} AND d.usado_en IS NULL
       AND d.intentos_fallidos<5 AND d.expira_en>$2
       AND (d.finalidad NOT IN ('RECUPERACION','LOGIN_ADMIN') OR c.situacion_operativa='HABILITADA')
       AND (d.finalidad<>'RECTIFICACION_CORREO' OR c.id IS NOT NULL)
       AND d.estado_envio IN ('PENDIENTE','ERROR')`,
      [id, at],
    );
    return rows[0] ?? null;
  }

  /**
   * Stores the verifier of a new confirmation token and restarts its ten
   * minutes from this send. Null when the row was used or expired meanwhile.
   */
  async arm(
    client: PoolClient,
    id: string,
    verifier: Buffer,
    at: Date,
  ): Promise<Date | null> {
    const { rows } = await client.query<{ expira_en: Date }>(
      `UPDATE criterika.desafios_verificacion
       SET verificador_hash=$2,expira_en=$3::timestamptz+make_interval(secs=>$4)
       WHERE id=$1 AND finalidad='RECTIFICACION_CORREO' AND usado_en IS NULL
       AND expira_en>$3 AND estado_envio IN ('PENDIENTE','ERROR')
       RETURNING expira_en`,
      [id, verifier, at, EMAIL_CONFIRMATION_TTL_MS / 1000],
    );
    return rows[0]?.expira_en ?? null;
  }

  async sent(client: PoolClient, id: string): Promise<void> {
    await client.query(
      `UPDATE criterika.desafios_verificacion SET estado_envio='ENVIADO',mensaje_envio_cifrado=NULL
       WHERE id=$1 AND finalidad IN ('RECUPERACION','LOGIN_ADMIN','ENTRADA_ARCO','RECTIFICACION_CORREO')`,
      [id],
    );
  }

  async failed(client: PoolClient, id: string): Promise<void> {
    await client.query(
      `UPDATE criterika.desafios_verificacion SET estado_envio='ERROR'
       WHERE id=$1 AND (mensaje_envio_cifrado IS NOT NULL OR finalidad='RECTIFICACION_CORREO')`,
      [id],
    );
  }
}
