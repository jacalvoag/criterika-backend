import { timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';

/** Contract Challenge and PrivacyIntakeSession values. */
export const INTAKE_CODE_TTL_MS = 10 * 60 * 1000;
export const INTAKE_RESEND_INTERVAL_MS = 60 * 1000;
export const INTAKE_CODE_MAX_FAILURES = 5;
export const INTAKE_TOKEN_TTL_MS = 30 * 60 * 1000;
/** Same hourly ceiling as password recovery, per destination address. */
export const INTAKE_MAX_ISSUES_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export interface IntakeChallengeView {
  id: string;
  expiraEn: string;
  reenvioDisponibleEn: string;
  vigenciaSegundos: number;
  maximoIntentos: number;
}
export type IssueResult =
  | { ok: true; challenge: IntakeChallengeView }
  | { ok: false; reason: 'RATE_LIMITED'; retryAfterSeconds: number }
  | { ok: false; reason: 'NOT_FOUND' };
export type VerifyResult =
  { kind: 'VERIFIED' } | { kind: 'INVALID' } | { kind: 'EXPIRED' };

const OPEN_CODE = `finalidad='ENTRADA_ARCO' AND clase='CODIGO'`;

/**
 * Serializes everything about one destination address: issues, resends and
 * verifications take this lock before any row lock, always in that order.
 */
function lockAddress(tx: PoolClient, email: string) {
  return tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'criterika:privacy-intake:' + email,
  ]);
}

/**
 * Codes and limited credentials of the external privacy channel in
 * `desafios_verificacion`. No account is involved or revealed: the address is
 * the only subject. Codes and tokens are stored only as keyed verifiers.
 */
export class PostgresPrivacyIntakeRepository {
  /** The address of a challenge, unlocked; the caller then takes the locks. */
  async addressOf(tx: PoolClient, challengeId: string): Promise<string | null> {
    const { rows } = await tx.query<{ correo_destino: string }>(
      `SELECT correo_destino FROM criterika.desafios_verificacion WHERE id=$1 AND ${OPEN_CODE}`,
      [challengeId],
    );
    return rows[0]?.correo_destino ?? null;
  }

  /**
   * Issues a code for the address. Refuses before 60 s from the previous one
   * and past five per hour; invalidates every older open code of the address.
   * With `replacing`, that challenge must still be open (a resend).
   */
  async issueCode(
    tx: PoolClient,
    input: {
      challengeId: string;
      email: string;
      verifier: Buffer;
      seal: (expiresAt: Date) => Uint8Array;
      replacing?: string;
    },
    clock: () => Date,
  ): Promise<IssueResult> {
    await lockAddress(tx, input.email);
    const at = clock();
    if (input.replacing) {
      const { rowCount } = await tx.query(
        `SELECT 1 FROM criterika.desafios_verificacion WHERE id=$1 AND ${OPEN_CODE}
         AND correo_destino=$2 AND usado_en IS NULL AND expira_en>$3 AND intentos_fallidos<$4 FOR UPDATE`,
        [input.replacing, input.email, at, INTAKE_CODE_MAX_FAILURES],
      );
      if (!rowCount) return { ok: false, reason: 'NOT_FOUND' };
    }
    const { rows } = await tx.query<{
      last: Date | null;
      oldest: Date | null;
      issued: number;
    }>(
      `SELECT max(creado_en) AS last,min(creado_en) AS oldest,count(*)::int AS issued
       FROM criterika.desafios_verificacion
       WHERE ${OPEN_CODE} AND correo_destino=$1 AND creado_en>$2`,
      [input.email, new Date(at.getTime() - HOUR_MS)],
    );
    const { last, oldest, issued } = rows[0];
    const waits: number[] = [];
    if (last && last.getTime() + INTAKE_RESEND_INTERVAL_MS > at.getTime())
      waits.push(last.getTime() + INTAKE_RESEND_INTERVAL_MS - at.getTime());
    if (oldest && issued >= INTAKE_MAX_ISSUES_PER_HOUR)
      waits.push(oldest.getTime() + HOUR_MS - at.getTime());
    if (waits.length)
      return {
        ok: false,
        reason: 'RATE_LIMITED',
        retryAfterSeconds: Math.max(1, Math.ceil(Math.max(...waits) / 1000)),
      };
    await tx.query(
      `UPDATE criterika.desafios_verificacion SET usado_en=$2,mensaje_envio_cifrado=NULL
       WHERE ${OPEN_CODE} AND correo_destino=$1 AND usado_en IS NULL`,
      [input.email, at],
    );
    const expiresAt = new Date(at.getTime() + INTAKE_CODE_TTL_MS);
    const resendAt = new Date(at.getTime() + INTAKE_RESEND_INTERVAL_MS);
    await tx.query(
      `INSERT INTO criterika.desafios_verificacion
       (id,clase,finalidad,correo_destino,verificador_hash,mensaje_envio_cifrado,creado_en,expira_en,reenvio_disponible_en)
       VALUES($1,'CODIGO','ENTRADA_ARCO',$2,$3,$4,$5,$6,$7)`,
      [
        input.challengeId,
        input.email,
        input.verifier,
        Buffer.from(input.seal(expiresAt)),
        at,
        expiresAt,
        resendAt,
      ],
    );
    return {
      ok: true,
      challenge: {
        id: input.challengeId,
        expiraEn: expiresAt.toISOString(),
        reenvioDisponibleEn: resendAt.toISOString(),
        vigenciaSegundos: INTAKE_CODE_TTL_MS / 1000,
        maximoIntentos: INTAKE_CODE_MAX_FAILURES,
      },
    };
  }

  /**
   * Checks the code under the address and row locks with an instant read
   * after them. A wrong code counts one failure (the fifth closes the
   * challenge), so the caller must commit an INVALID result. A right one
   * closes the challenge and stores the limited credential.
   */
  async verifyCode(
    tx: PoolClient,
    input: {
      challengeId: string;
      email: string;
      expected: Buffer;
      credentialId: string;
      credentialVerifier: Buffer;
    },
    clock: () => Date,
  ): Promise<VerifyResult> {
    await lockAddress(tx, input.email);
    const { rows } = await tx.query<{
      hash: Buffer;
      expira_en: Date;
      usado_en: Date | null;
      intentos_fallidos: number;
    }>(
      `SELECT verificador_hash AS hash,expira_en,usado_en,intentos_fallidos
       FROM criterika.desafios_verificacion WHERE id=$1 AND ${OPEN_CODE} AND correo_destino=$2 FOR UPDATE`,
      [input.challengeId, input.email],
    );
    const row = rows[0];
    const at = clock();
    if (
      !row ||
      row.usado_en !== null ||
      row.intentos_fallidos >= INTAKE_CODE_MAX_FAILURES
    )
      return { kind: 'INVALID' };
    const matches =
      row.hash.length === input.expected.length &&
      timingSafeEqual(row.hash, input.expected);
    if (row.expira_en.getTime() <= at.getTime())
      return matches ? { kind: 'EXPIRED' } : { kind: 'INVALID' };
    if (!matches) {
      await tx.query(
        `UPDATE criterika.desafios_verificacion
         SET intentos_fallidos=LEAST(intentos_fallidos+1,$3),
             usado_en=CASE WHEN intentos_fallidos+1>=$3 THEN $2 ELSE usado_en END,
             mensaje_envio_cifrado=CASE WHEN intentos_fallidos+1>=$3 THEN NULL ELSE mensaje_envio_cifrado END
         WHERE id=$1`,
        [input.challengeId, at, INTAKE_CODE_MAX_FAILURES],
      );
      return { kind: 'INVALID' };
    }
    await tx.query(
      `UPDATE criterika.desafios_verificacion SET usado_en=$2,mensaje_envio_cifrado=NULL WHERE id=$1`,
      [input.challengeId, at],
    );
    await tx.query(
      `INSERT INTO criterika.desafios_verificacion
       (id,clase,finalidad,desafio_padre_id,correo_destino,verificador_hash,creado_en,expira_en,estado_envio)
       VALUES($1,'TOKEN_ENTRADA_ARCO','ENTRADA_ARCO',$2,$3,$4,$5,$6,'ENVIADO')`,
      [
        input.credentialId,
        input.challengeId,
        input.email,
        input.credentialVerifier,
        at,
        new Date(at.getTime() + INTAKE_TOKEN_TTL_MS),
      ],
    );
    return { kind: 'VERIFIED' };
  }

  /** The verified address of an unexpired credential, or null. */
  async activeCredential(
    tx: PoolClient,
    credentialId: string,
    verifier: Buffer,
    at: Date,
  ): Promise<string | null> {
    const { rows } = await tx.query<{ correo_destino: string; hash: Buffer }>(
      `SELECT correo_destino,verificador_hash AS hash FROM criterika.desafios_verificacion
       WHERE id=$1 AND clase='TOKEN_ENTRADA_ARCO' AND finalidad='ENTRADA_ARCO'
       AND usado_en IS NULL AND expira_en>$2`,
      [credentialId, at],
    );
    const row = rows[0];
    return row &&
      row.hash.length === verifier.length &&
      timingSafeEqual(row.hash, verifier)
      ? row.correo_destino
      : null;
  }
}
