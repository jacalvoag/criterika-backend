import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  completeCase,
  unconfirmedEmail,
} from '../../operations/privacy/privacy-cases.js';

/** Lifetime of the token that confirms a rectified address. */
export const EMAIL_RECTIFICATION_TTL_MS = 10 * 60 * 1000;
/** Wrong attempts one token tolerates before it is invalidated. */
export const EMAIL_RECTIFICATION_MAX_FAILURES = 5;

/** What the rectification needs from the secrets of the mail; the key stays outside the database. */
export interface EmailRectificationProtection {
  generateEmailRectificationToken(challengeId: string): string;
  parseEmailRectificationToken(token: string): { challengeId: string } | null;
  emailRectificationVerifier(challengeId: string, token: string): Buffer;
  protectMail(payload: {
    kind: 'EMAIL_RECTIFICATION';
    challengeId: string;
    destinationEmail: string;
    token: string;
    expiresAt: Date;
  }): Uint8Array;
}

export interface PendingEmailConfirmation {
  accountId: string;
  email: string;
  expiresAt: Date;
  expired: boolean;
}

export type EmailConfirmation = 'CONFIRMED' | 'INVALID' | 'CONFLICT';

/**
 * The address of an account changes only after the holder proves control of
 * the new one. The administrator's resolution authorizes the change and the
 * execution issues a one-use token that is mailed to the new address; this
 * class issues it, and confirms it in a single transaction that replaces the
 * address, revokes the sessions and closes the case when nothing else is
 * pending. The same implementation serves the administrative execution and the
 * public confirmation route.
 */
export class EmailRectification {
  constructor(private readonly protection: EmailRectificationProtection) {}

  /**
   * Whether the approved address of a case is still unconfirmed. It is decided
   * by the confirmation recorded on the case (see `unconfirmedEmail`), not by
   * the account or the token: a token cleaned up unused leaves the case pending
   * and ready to be issued again; a confirmed one stays confirmed.
   * `expired` is true when no live token remains.
   */
  async pending(
    tx: PoolClient,
    requestId: string,
    at: Date,
  ): Promise<PendingEmailConfirmation | null> {
    const waiting = await unconfirmedEmail(tx, requestId, at);
    if (!waiting) return null;
    return {
      accountId: waiting.accountId,
      email: waiting.email,
      expiresAt: waiting.until,
      expired: +waiting.until <= +at,
    };
  }

  /**
   * Opens a new confirmation for the approved address. Any earlier one that
   * was not used is invalidated (the newest token is the only valid one) and
   * the mail is sealed so the worker sends it after commit.
   */
  async issue(
    tx: PoolClient,
    input: {
      requestId: string;
      accountId: string;
      email: string;
      at: Date;
    },
  ): Promise<{ id: string; expiresAt: Date }> {
    const previous = await tx.query<{ id: string }>(
      `UPDATE criterika.desafios_verificacion SET mensaje_envio_cifrado=NULL,intentos_fallidos=${EMAIL_RECTIFICATION_MAX_FAILURES}
        WHERE solicitud_privacidad_id=$1 AND finalidad='RECTIFICACION_CORREO' AND usado_en IS NULL
        RETURNING id`,
      [input.requestId],
    );
    const id = randomUUID();
    const expiresAt = new Date(+input.at + EMAIL_RECTIFICATION_TTL_MS);
    const token = this.protection.generateEmailRectificationToken(id);
    await tx.query(
      `INSERT INTO criterika.desafios_verificacion
         (id,clase,finalidad,cuenta_id,solicitud_privacidad_id,desafio_padre_id,correo_destino,verificador_hash,creado_en,expira_en,estado_envio,mensaje_envio_cifrado)
       VALUES ($1,'CONFIRMACION_CORREO','RECTIFICACION_CORREO',$2,$3,$4,$5,$6,$7,$8,'PENDIENTE',$9)`,
      [
        id,
        input.accountId,
        input.requestId,
        previous.rows[0]?.id ?? null,
        input.email,
        this.protection.emailRectificationVerifier(id, token),
        input.at,
        expiresAt,
        Buffer.from(
          this.protection.protectMail({
            kind: 'EMAIL_RECTIFICATION',
            challengeId: id,
            destinationEmail: input.email,
            token,
            expiresAt,
          }),
        ),
      ],
    );
    return { id, expiresAt };
  }

  /**
   * Confirms the address with the token. A failure never says why: the token
   * is unknown, used, expired, exhausted, wrong or of an account that can no
   * longer change. A wrong token counts against the same challenge. An address
   * that another account holds by now is a conflict and nothing changes.
   */
  async confirm(
    tx: PoolClient,
    token: string,
    clock: () => Date,
  ): Promise<EmailConfirmation> {
    const parsed = this.protection.parseEmailRectificationToken(token);
    if (!parsed) return 'INVALID';
    const found = await tx.query<{
      id: string;
      cuenta_id: string | null;
      solicitud: string | null;
      correo_destino: string;
      verificador_hash: Buffer;
      intentos_fallidos: number;
      expira_en: Date;
      usado_en: Date | null;
    }>(
      `SELECT id,cuenta_id,solicitud_privacidad_id AS solicitud,correo_destino,verificador_hash,intentos_fallidos,expira_en,usado_en
         FROM criterika.desafios_verificacion
        WHERE id=$1 AND finalidad='RECTIFICACION_CORREO' FOR UPDATE`,
      [parsed.challengeId],
    );
    const challenge = found.rows[0];
    // Decided after any wait for the lock: a token that expired meanwhile is expired.
    const at = clock();
    if (
      !challenge ||
      !challenge.cuenta_id ||
      !challenge.solicitud ||
      challenge.usado_en ||
      +challenge.expira_en <= +at ||
      challenge.intentos_fallidos >= EMAIL_RECTIFICATION_MAX_FAILURES
    )
      return 'INVALID';
    const expected = this.protection.emailRectificationVerifier(
      challenge.id,
      token,
    );
    if (
      expected.length !== challenge.verificador_hash.length ||
      !timingSafeEqual(expected, challenge.verificador_hash)
    ) {
      await tx.query(
        'UPDATE criterika.desafios_verificacion SET intentos_fallidos=intentos_fallidos+1 WHERE id=$1',
        [challenge.id],
      );
      return 'INVALID';
    }
    const account = await tx.query(
      `SELECT 1 FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR' AND situacion_operativa='HABILITADA' FOR UPDATE`,
      [challenge.cuenta_id],
    );
    if (!account.rowCount) return 'INVALID';
    // The wait for the account can cross the expiry too: decide again, with a new clock.
    const applied = clock();
    if (+challenge.expira_en <= +applied) return 'INVALID';
    const taken = await tx.query(
      'SELECT 1 FROM criterika.cuentas WHERE correo_normalizado=$1 AND id<>$2',
      [challenge.correo_destino, challenge.cuenta_id],
    );
    if (taken.rowCount) return 'CONFLICT';
    await tx.query(
      `UPDATE criterika.cuentas SET correo_normalizado=$2,correo_presentacion=$2,correo_confirmado_en=$3,version=version+1 WHERE id=$1`,
      [challenge.cuenta_id, challenge.correo_destino, applied],
    );
    await tx.query(
      'UPDATE criterika.sesiones SET revocada_en=COALESCE(revocada_en,$2) WHERE cuenta_id=$1',
      [challenge.cuenta_id, applied],
    );
    // Codes mailed to the old address must not outlive it.
    await tx.query(
      `UPDATE criterika.desafios_verificacion SET usado_en=$2,mensaje_envio_cifrado=NULL
        WHERE cuenta_id=$1 AND finalidad='RECUPERACION' AND usado_en IS NULL`,
      [challenge.cuenta_id, applied],
    );
    await tx.query(
      'UPDATE criterika.desafios_verificacion SET usado_en=transaction_timestamp(),mensaje_envio_cifrado=NULL WHERE id=$1',
      [challenge.id],
    );
    // The audit event (system actor, case and authorizing administrator) is born with the change.
    await tx.query('SELECT criterika.registrar_confirmacion_correo($1::uuid)', [
      challenge.solicitud,
    ]);
    // The confirmation outlives the token and later changes of the account.
    await tx.query(
      `UPDATE criterika.pasos_ejecucion_privacidad p
          SET evidencia_minima=p.evidencia_minima||'{"correoConfirmado":true}'::jsonb
         FROM criterika.ejecuciones_privacidad e
        WHERE e.id=p.ejecucion_id AND e.solicitud_id=$1 AND p.tipo='DATOS_OPERATIVOS'`,
      [challenge.solicitud],
    );
    await completeCase(tx, challenge.solicitud, applied);
    return 'CONFIRMED';
  }
}
