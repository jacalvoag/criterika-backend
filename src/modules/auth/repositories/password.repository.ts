import { Injectable } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  RECOVERY_CODE_MAX_FAILURES,
  RECOVERY_CODE_TTL_MS,
  RECOVERY_ISSUE_WINDOW_MS,
  RECOVERY_MAX_ISSUES_PER_HOUR,
  RECOVERY_REISSUE_INTERVAL_MS,
} from '../password-recovery-limits.js';
import {
  PersistenceInvariantError,
  requireOne,
} from '../../../database/persistence-values.js';

export interface RecoveryCodeInput {
  challengeId: string;
  accountId: string;
  verifierHash: Uint8Array;
  /**
   * Sealed message, or a function that seals it for the expiry persisted with
   * the challenge. The function runs after the account lock, so the mail and
   * the row carry the same instant.
   */
  encryptedMail: Uint8Array | ((expiresAt: Date) => Uint8Array);
}
export type RecoveryCodeResult = { kind: 'verified' } | { kind: 'invalid' };
function verifier(value: Uint8Array): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32)
    throw new PersistenceInvariantError(
      'Verificador de recuperación inválido.',
    );
  return Buffer.from(value);
}
function passwordHash(value: string): string {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    !/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]{22,}\$[A-Za-z0-9+/]{43,}$/.test(
      value,
    )
  )
    throw new PersistenceInvariantError(
      'Se requiere un hash Argon2id protegido.',
    );
  return value;
}
function instant(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
    throw new PersistenceInvariantError('Instante de contraseña inválido.');
  return new Date(value.getTime());
}

/** SQL only. Plain passwords/tokens, Argon2 comparison, mail and HTTP belong to auth/accounts. */
@Injectable()
export class PostgresPasswordRepository {
  /** Internal credential only: never return through HTTP or log it. Authenticate the ID first. */
  async findOwnedCredential(
    tx: PoolClient,
    authenticatedPlayerId: string,
    forUpdate = false,
  ): Promise<string | null> {
    const { rows } = await tx.query<{ hash: string }>(
      `SELECT contrasena_hash AS hash FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR'${forUpdate ? ' FOR UPDATE' : ''}`,
      [authenticatedPlayerId],
    );
    return rows[0]?.hash ?? null;
  }

  private async requireContext(tx: PoolClient, playerId?: string) {
    const { rows } = await tx.query<{ allowed: boolean }>(
      `SELECT CASE WHEN $1::uuid IS NULL THEN current_setting('criterika.actor_tipo',true)='SISTEMA'
       ELSE current_setting('criterika.actor_tipo',true)='JUGADOR'
         AND NULLIF(current_setting('criterika.actor_id',true),'')::uuid=$1 END AS allowed`,
      [playerId ?? null],
    );
    if (rows[0]?.allowed !== true)
      throw new PersistenceInvariantError(
        'Contexto de contraseña no autorizado.',
      );
  }

  private async lockAccount(tx: PoolClient, accountId: string) {
    const { rows } = await tx.query<{
      rol: 'JUGADOR' | 'ADMINISTRADOR';
      passwordHash: string;
      correo: string;
      situacion: string;
      confirmedAt: Date | null;
    }>(
      `SELECT rol,contrasena_hash AS "passwordHash",correo_presentacion AS correo,
       situacion_operativa AS situacion,correo_confirmado_en AS "confirmedAt"
       FROM criterika.cuentas WHERE id=$1 FOR UPDATE`,
      [accountId],
    );
    return rows[0] ?? null;
  }

  /**
   * Issues a six-digit recovery challenge. Under the account lock it refuses
   * when another one was issued less than 60 s ago or when the account already
   * received the hourly maximum, and it invalidates every earlier open
   * challenge, so at most one code is active per account.
   */
  async createRecoveryCode(
    tx: PoolClient,
    input: RecoveryCodeInput,
    clock: () => Date = () => new Date(),
  ): Promise<boolean> {
    const hash = verifier(input.verifierHash);
    if (
      typeof input.encryptedMail !== 'function' &&
      (!(input.encryptedMail instanceof Uint8Array) ||
        !input.encryptedMail.byteLength)
    )
      throw new PersistenceInvariantError(
        'Se requiere un mensaje de recuperación cifrado.',
      );
    await this.requireContext(tx);
    const account = await this.lockAccount(tx, input.accountId);
    if (!account || account.situacion !== 'HABILITADA' || !account.confirmedAt)
      return false;
    // Read after the account lock: the wait for it can be arbitrarily long.
    const at = instant(clock());
    const expiresAt = new Date(at.getTime() + RECOVERY_CODE_TTL_MS);
    const sealed =
      typeof input.encryptedMail === 'function'
        ? input.encryptedMail(expiresAt)
        : input.encryptedMail;
    if (!(sealed instanceof Uint8Array) || !sealed.byteLength)
      throw new PersistenceInvariantError(
        'Se requiere un mensaje de recuperación cifrado.',
      );
    const mail = Buffer.from(sealed);
    const recent = await tx.query<{ last: Date | null; issued: string }>(
      `SELECT max(creado_en) AS last, count(*)::text AS issued
       FROM criterika.desafios_verificacion
       WHERE cuenta_id=$1 AND finalidad='RECUPERACION' AND creado_en>$2`,
      [input.accountId, new Date(at.getTime() - RECOVERY_ISSUE_WINDOW_MS)],
    );
    const last = recent.rows[0]?.last;
    if (
      (last && last.getTime() > at.getTime() - RECOVERY_REISSUE_INTERVAL_MS) ||
      Number(recent.rows[0]?.issued ?? 0) >= RECOVERY_MAX_ISSUES_PER_HOUR
    )
      return false;
    await tx.query(
      `UPDATE criterika.desafios_verificacion
       SET usado_en=$2,mensaje_envio_cifrado=NULL
       WHERE cuenta_id=$1 AND finalidad='RECUPERACION' AND usado_en IS NULL`,
      [input.accountId, at],
    );
    await tx.query(
      `INSERT INTO criterika.desafios_verificacion
       (id,clase,finalidad,cuenta_id,correo_destino,verificador_hash,mensaje_envio_cifrado,creado_en,expira_en,reenvio_disponible_en)
       VALUES($1,'CODIGO','RECUPERACION',$2,$3,$4,$5,$6,$7,$8)`,
      [
        input.challengeId,
        input.accountId,
        account.correo,
        hash,
        mail,
        at,
        expiresAt,
        new Date(at.getTime() + RECOVERY_REISSUE_INTERVAL_MS),
      ],
    );
    return true;
  }

  /**
   * Verifies the code of the account's active challenge and, if correct,
   * replaces the password in the same transaction. A wrong code counts one
   * failure under the lock (the fifth closes the challenge); the transaction
   * must commit on `invalid` so the count persists. `verifierFor` derives the
   * expected verifier from the challenge found under the lock.
   */
  async resetWithCode(
    tx: PoolClient,
    accountId: string,
    verifierFor: (challengeId: string) => Uint8Array,
    newPasswordHash: string,
    clock: () => Date = () => new Date(),
  ): Promise<RecoveryCodeResult> {
    const next = passwordHash(newPasswordHash);
    await this.requireContext(tx);
    const account = await this.lockAccount(tx, accountId);
    if (!account || account.situacion !== 'HABILITADA' || !account.confirmedAt)
      return { kind: 'invalid' };
    // Read after the account lock; the challenge lock below can wait too.
    const lockedAt = instant(clock());
    const { rows } = await tx.query<{
      id: string;
      hash: Buffer;
      expiresAt: Date;
      usedAt: Date | null;
      failures: number;
    }>(
      `SELECT id,verificador_hash AS hash,expira_en AS "expiresAt",usado_en AS "usedAt",
         intentos_fallidos AS failures
       FROM criterika.desafios_verificacion
       WHERE cuenta_id=$1 AND clase='CODIGO' AND finalidad='RECUPERACION'
         AND usado_en IS NULL AND intentos_fallidos<$3 AND creado_en<=$2
       ORDER BY creado_en DESC,id LIMIT 1 FOR UPDATE`,
      [accountId, lockedAt, RECOVERY_CODE_MAX_FAILURES],
    );
    const challenge = rows[0];
    if (!challenge) return { kind: 'invalid' };
    // Fresh instant after the challenge lock: expiry, use and failures are
    // decided on the row as locked, never on the instant before the waits.
    const at = instant(clock());
    if (
      challenge.usedAt !== null ||
      challenge.failures >= RECOVERY_CODE_MAX_FAILURES ||
      challenge.expiresAt.getTime() <= at.getTime()
    )
      return { kind: 'invalid' };
    const expected = verifier(verifierFor(challenge.id));
    if (
      expected.length !== challenge.hash.length ||
      !timingSafeEqual(expected, challenge.hash)
    ) {
      await tx.query(
        `UPDATE criterika.desafios_verificacion
         SET intentos_fallidos=LEAST(intentos_fallidos+1,$3),
             usado_en=CASE WHEN intentos_fallidos+1>=$3 THEN $2 ELSE usado_en END,
             mensaje_envio_cifrado=CASE WHEN intentos_fallidos+1>=$3 THEN NULL ELSE mensaje_envio_cifrado END
         WHERE id=$1`,
        [challenge.id, at, RECOVERY_CODE_MAX_FAILURES],
      );
      return { kind: 'invalid' };
    }
    await tx.query(
      `UPDATE criterika.desafios_verificacion SET usado_en=$2,mensaje_envio_cifrado=NULL WHERE id=$1`,
      [challenge.id, at],
    );
    await this.replaceAndInvalidate(tx, accountId, next, at);
    return { kind: 'verified' };
  }

  /** Caller verifies current plaintext and non-reuse before supplying its observed stored hash. */
  async changeOwned(
    tx: PoolClient,
    accountId: string,
    expectedPasswordHash: string,
    newPasswordHash: string,
    clock: () => Date = () => new Date(),
  ): Promise<'changed' | 'credential_conflict' | 'unavailable'> {
    const next = passwordHash(newPasswordHash);
    if (
      typeof expectedPasswordHash !== 'string' ||
      !expectedPasswordHash ||
      next === expectedPasswordHash
    )
      throw new PersistenceInvariantError('Cambio de credencial inválido.');
    await this.requireContext(tx, accountId);
    const account = await this.lockAccount(tx, accountId);
    if (
      !account ||
      account.rol !== 'JUGADOR' ||
      account.situacion !== 'HABILITADA'
    )
      return 'unavailable';
    if (account.passwordHash !== expectedPasswordHash)
      return 'credential_conflict';
    await this.replaceAndInvalidate(tx, accountId, next, instant(clock()));
    return 'changed';
  }

  private async replaceAndInvalidate(
    tx: PoolClient,
    accountId: string,
    next: string,
    at: Date,
  ) {
    const changed = await tx.query(
      'UPDATE criterika.cuentas SET contrasena_hash=$2,version=version+1 WHERE id=$1',
      [accountId, next],
    );
    requireOne(changed.rowCount);
    // Revoke every unrevoked session, including expired or anomalously future-dated rows.
    await tx.query(
      `UPDATE criterika.sesiones SET revocada_en=$2,identidad_confirmada_en=NULL
      WHERE cuenta_id=$1 AND revocada_en IS NULL`,
      [accountId, at],
    );
    await tx.query(
      `UPDATE criterika.desafios_verificacion
      SET usado_en=COALESCE(usado_en,$2),mensaje_envio_cifrado=NULL
      WHERE cuenta_id=$1 AND (finalidad='RECUPERACION' OR (finalidad='LOGIN_ADMIN'
      AND EXISTS(SELECT 1 FROM criterika.cuentas WHERE id=$1 AND rol='ADMINISTRADOR')))`,
      [accountId, at],
    );
  }
}
