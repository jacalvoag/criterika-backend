import type { Pool } from 'pg';
import type { Mailer } from '@nestjs/mail';
import {
  SecurityMailProtection,
  type PrivacyNoticePayload,
} from './security-mail-protection.js';

const MAX_ATTEMPTS = 10;
const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000];

/** Subject and text of a privacy notice. It names the case and never its private content. */
export function composePrivacyNotice(payload: PrivacyNoticePayload): {
  subject: string;
  text: string;
} {
  const open = 'Puedes consultar el detalle dentro de la aplicación.';
  if (payload.tipo === 'MENSAJE')
    return {
      subject: `Novedad en tu solicitud de privacidad ${payload.folio}`,
      text: `Hay un nuevo mensaje en tu solicitud ${payload.folio}. ${open}`,
    };
  if (payload.tipo === 'AMPLIACION')
    return {
      subject: `Ampliación de plazo en tu solicitud ${payload.folio}`,
      text: `El plazo de tu solicitud ${payload.folio} se amplió hasta ${payload.detalle}. ${open}`,
    };
  return {
    subject: `Resolución de tu solicitud de privacidad ${payload.folio}`,
    text: `Tu solicitud ${payload.folio} tiene una resolución (${payload.detalle}). ${open}`,
  };
}

/**
 * Sends the privacy notices after commit. The only fact it records on success is
 * that the SMTP provider accepted the message; whether the holder received it is
 * never claimed. The task keeps one row per act, so a retry never makes a second
 * intent, and the provider receives the task id as idempotency key.
 */
export class PrivacyNoticeWorker {
  constructor(
    private readonly pool: Pool,
    private readonly protection: SecurityMailProtection,
    private readonly mailer: Pick<Mailer, 'send'>,
  ) {}

  async drain(
    limit = 20,
    clock: () => Date = () => new Date(),
    signal?: AbortSignal,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('Límite de envíos inválido.');
    const client = await this.pool.connect();
    let discard = false;
    const counts = { sent: 0, failed: 0, skipped: 0 };
    try {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM control_sql.avisos_privacidad
          WHERE estado_envio IN ('PENDIENTE','ERROR') AND intentos<$2
            AND mensaje_envio_cifrado IS NOT NULL
            AND (reintentar_en IS NULL OR reintentar_en<=$3)
          ORDER BY creado_en,id LIMIT $1`,
        [limit, MAX_ATTEMPTS, clock()],
      );
      for (const { id } of rows) {
        if (discard || signal?.aborted) break;
        const lock = 'criterika:privacy-notice:' + id;
        const got = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
          [lock],
        );
        if (!got.rows[0]!.locked) {
          counts.skipped++;
          continue;
        }
        try {
          // Everything that made it a candidate is decided again under the lock,
          // with the current time: another worker may have failed it meanwhile.
          const loaded = await client.query<{
            mensaje_envio_cifrado: Buffer;
            correo_destino: string;
            intentos: number;
          }>(
            `SELECT mensaje_envio_cifrado,correo_destino,intentos FROM control_sql.avisos_privacidad
              WHERE id=$1 AND estado_envio IN ('PENDIENTE','ERROR') AND intentos<$2
                AND mensaje_envio_cifrado IS NOT NULL
                AND (reintentar_en IS NULL OR reintentar_en<=$3)`,
            [id, MAX_ATTEMPTS, clock()],
          );
          const row = loaded.rows[0];
          if (!row) {
            counts.skipped++;
            continue;
          }
          let payload: PrivacyNoticePayload;
          try {
            payload = this.protection.recoverNotice(
              id,
              row.mensaje_envio_cifrado,
            );
            if (payload.destinationEmail !== row.correo_destino)
              throw new Error();
          } catch {
            await client.query(
              `UPDATE control_sql.avisos_privacidad SET estado_envio='ERROR',codigo_error='MENSAJE_NO_RECUPERABLE',
                      intentos=$2,mensaje_envio_cifrado=NULL,ultimo_intento_en=$3 WHERE id=$1`,
              [id, MAX_ATTEMPTS, clock()],
            );
            counts.failed++;
            continue;
          }
          const message = composePrivacyNotice(payload);
          try {
            await this.mailer.send({
              to: payload.destinationEmail,
              subject: message.subject,
              text: message.text,
              idempotencyKey: id,
              retry: false,
              signal: signal
                ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
                : AbortSignal.timeout(15000),
            });
          } catch {
            const attempts = row.intentos + 1;
            const at = clock();
            const exhausted = attempts >= MAX_ATTEMPTS;
            await client.query(
              `UPDATE control_sql.avisos_privacidad SET estado_envio='ERROR',intentos=$2,ultimo_intento_en=$3,
                      reintentar_en=$4,codigo_error=$5 WHERE id=$1`,
              [
                id,
                attempts,
                at,
                exhausted
                  ? null
                  : new Date(+at + BACKOFF_MS[Math.min(attempts - 1, 3)]!),
                exhausted ? 'AGOTADO' : 'PROVEEDOR_NO_DISPONIBLE',
              ],
            );
            counts.failed++;
            continue;
          }
          const at = clock();
          await client.query(
            `UPDATE control_sql.avisos_privacidad SET estado_envio='ENVIADO',aceptado_smtp_en=$2,ultimo_intento_en=$2,
                    intentos=intentos+1,reintentar_en=NULL,codigo_error=NULL,mensaje_envio_cifrado=NULL WHERE id=$1`,
            [id, at],
          );
          counts.sent++;
        } finally {
          try {
            await client.query(
              'SELECT pg_advisory_unlock(hashtextextended($1,0))',
              [lock],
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
