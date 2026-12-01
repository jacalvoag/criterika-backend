import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  PrivacyNoticePayload,
  SecurityMailProtection,
} from '../../infrastructure/registration/security-mail-protection.js';

export const NOTICE_MAX_ATTEMPTS = 10;

export interface NoticeInput {
  requestId: string;
  tipo: PrivacyNoticePayload['tipo'];
  /** The act that originates the notice: its message, extension or resolution. */
  referenceId: string;
  email: string;
  folio: string;
  detalle: string | null;
  at: Date;
}

/**
 * Durable email notice of an administrative act on a privacy case. The task is
 * created in the transaction of the act, so there is no act without a task and
 * no task without an act. (tipo, referencia) is the intent: enqueueing it again
 * returns the existing task. The body is sealed and carries no private text.
 */
export class PrivacyNotices {
  constructor(
    private readonly protection: Pick<SecurityMailProtection, 'protectNotice'>,
  ) {}

  async enqueue(tx: PoolClient, input: NoticeInput): Promise<void> {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO control_sql.avisos_privacidad(id,solicitud_id,tipo,referencia_id,correo_destino,creado_en,mensaje_envio_cifrado)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tipo,referencia_id) DO NOTHING`,
      [
        id,
        input.requestId,
        input.tipo,
        input.referenceId,
        input.email,
        input.at,
        this.protection.protectNotice(id, {
          tipo: input.tipo,
          destinationEmail: input.email,
          folio: input.folio,
          detalle: input.detalle,
        }),
      ],
    );
  }
}
