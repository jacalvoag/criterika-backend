import type { Pool } from 'pg';
import type { Mailer } from '@nestjs/mail';
import { PostgresSecurityMailRepository } from '../../modules/auth/repositories/security-mail.repository.js';
import {
  SecurityMailProtection,
  type SecurityMailPayload,
} from './security-mail-protection.js';

const EXPECTED_KIND: Record<string, SecurityMailPayload['kind']> = {
  RECUPERACION: 'RECOVERY_CODE',
  LOGIN_ADMIN: 'ADMIN_CODE',
  ENTRADA_ARCO: 'PRIVACY_INTAKE_CODE',
  RECTIFICACION_CORREO: 'EMAIL_RECTIFICATION',
};

/** Subject and text of each security mail; the token or code is never logged. */
export function composeSecurityMail(payload: SecurityMailPayload): {
  subject: string;
  text: string;
} {
  const until = payload.expiresAt.toISOString();
  if (payload.kind === 'RECOVERY_CODE') {
    return {
      subject: 'Código para recuperar tu contraseña de Criterika',
      text: `Tu código de recuperación es ${payload.code}. Escríbelo en la aplicación junto con tu correo y tu nueva contraseña.\nVence en 10 minutos (${until}) y solo puede usarse una vez. Si no lo solicitaste, ignora este mensaje.`,
    };
  }
  if (payload.kind === 'PRIVACY_INTAKE_CODE') {
    return {
      subject: 'Código para tu solicitud de privacidad en Criterika',
      text: `Tu código es ${payload.code}. Escríbelo en la aplicación para presentar o consultar solicitudes de privacidad de este correo.\nVence en 10 minutos (${until}). No inicia sesión en el juego ni acredita por sí solo tu identidad. Si no lo solicitaste, ignora este mensaje.`,
    };
  }
  if (payload.kind === 'EMAIL_RECTIFICATION') {
    return {
      subject: 'Confirma tu nuevo correo de Criterika',
      text: `Una solicitud de privacidad aprobada cambia el correo de tu cuenta a esta dirección. Para confirmarlo, escribe este código en la aplicación:\n${payload.token}\nVence en 10 minutos (${until}) y solo puede usarse una vez. Hasta que lo confirmes, tu correo actual no cambia. Si no esperabas este mensaje, ignóralo.`,
    };
  }
  return {
    subject: 'Código de acceso administrativo de Criterika',
    text: `Tu código de acceso es ${payload.code}. Vence ${until}. Si no lo solicitaste, avisa al responsable de seguridad.`,
  };
}

export class SecurityMailWorker {
  constructor(
    private readonly pool: Pool,
    private readonly repository: PostgresSecurityMailRepository,
    private readonly protection: SecurityMailProtection,
    private readonly mailer: Pick<Mailer, 'send'>,
  ) {}

  /** Called by the bounded internal scheduler after commit, never by a route directly. */
  async drain(
    limit = 20,
    clock: () => Date = () => new Date(),
    signal?: AbortSignal,
  ) {
    const client = await this.pool.connect();
    let discard = false;
    const counts = { sent: 0, failed: 0, skipped: 0 };
    try {
      const candidates = await this.repository.candidates(client, limit);
      for (const c of candidates) {
        if (discard || signal?.aborted) break;
        const lockName = 'criterika:security-mail:' + c.lockKey;
        const { rows } = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
          [lockName],
        );
        if (!rows[0].locked) {
          counts.skipped++;
          continue;
        }
        try {
          const row = await this.repository.load(client, c.id, clock());
          if (!row) {
            counts.skipped++;
            continue;
          }
          let payload: SecurityMailPayload;
          try {
            if (!row.mensaje_envio_cifrado) throw new Error();
            payload = this.protection.recoverMail(
              c.id,
              row.mensaje_envio_cifrado,
            );
            if (
              payload.kind !== EXPECTED_KIND[row.finalidad] ||
              payload.destinationEmail !== row.correo_destino ||
              payload.expiresAt.getTime() !== row.expira_en.getTime()
            )
              throw new Error('Mensaje no válido.');
          } catch {
            // A message that cannot be recovered must not block the others.
            await this.repository.failed(client, c.id);
            counts.failed++;
            continue;
          }
          const message = composeSecurityMail(payload);
          try {
            await this.mailer.send({
              to: payload.destinationEmail,
              subject: message.subject,
              text: message.text,
              idempotencyKey: c.id,
              retry: false,
              signal: signal
                ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
                : AbortSignal.timeout(15000),
            });
          } catch {
            await this.repository.failed(client, c.id);
            counts.failed++;
            continue;
          }
          await this.repository.sent(client, c.id);
          counts.sent++;
        } finally {
          try {
            await client.query(
              'SELECT pg_advisory_unlock(hashtextextended($1,0))',
              [lockName],
            );
          } catch {
            discard = true;
          }
        }
      }
      if (discard) throw new Error('No se pudo liberar el envío.');
      return counts;
    } finally {
      client.release(discard);
    }
  }
}
