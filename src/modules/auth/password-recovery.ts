import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AccountRole } from '../accounts/repositories/login-account.repository.js';
import {
  isRegistrationMailbox,
  normalizeRegistrationEmail,
} from './registration-email.js';

/** Recovery links last ten minutes (contract); one account may receive one per minute. */
export const RECOVERY_REISSUE_INTERVAL_MS = 60 * 1000;
export const RECOVERY_ACKNOWLEDGEMENT = {
  mensaje: 'Si corresponde, recibirás instrucciones en el correo indicado.',
} as const;

const length = (value: string) => Array.from(value).length;

/** Contract EmailInput: closed object. */
export function parsePasswordRecoveryRequest(
  body: unknown,
): { ok: true; email: string } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'correo'
  )
    return { ok: false };
  const { correo } = body as Record<string, unknown>;
  if (typeof correo !== 'string' || correo.length > 254) return { ok: false };
  const email = normalizeRegistrationEmail(correo);
  return isRegistrationMailbox(email) ? { ok: true, email } : { ok: false };
}

/** Contract ResetPasswordInput: opaque token of 32..4096 characters and a new password. */
export function parsePasswordResetInput(
  body: unknown,
): { ok: true; value: { token: string; newPassword: string } } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join() !== 'nuevaContrasena,token'
  )
    return { ok: false };
  const { token, nuevaContrasena } = body as Record<string, unknown>;
  if (
    typeof token !== 'string' ||
    token.length < 32 ||
    token.length > 4096 ||
    typeof nuevaContrasena !== 'string' ||
    nuevaContrasena.includes('\0') ||
    length(nuevaContrasena) < 12 ||
    length(nuevaContrasena) > 128
  )
    return { ok: false };
  return { ok: true, value: { token, newPassword: nuevaContrasena } };
}

export interface PasswordRecoveryDependencies {
  accounts: {
    findByNormalizedEmail(
      tx: PoolClient,
      email: string,
      role: AccountRole,
    ): Promise<{
      id: string;
      correoConfirmadoEn: Date | null;
      situacionOperativa: string;
    } | null>;
  };
  recoveries: {
    createRecovery(
      tx: PoolClient,
      input: {
        challengeId: string;
        accountId: string;
        verifierHash: Uint8Array;
        encryptedMail: Uint8Array;
        notIssuedAfter: Date;
      },
      clock: () => Date,
    ): Promise<boolean>;
    reset(
      tx: PoolClient,
      challengeId: string,
      verifierHash: Uint8Array,
      newPasswordHash: string,
      clock: () => Date,
    ): Promise<boolean>;
  };
  protection: {
    issueRecovery(challengeId: string): { token: string; verifier: Buffer };
    parseRecoveryToken(
      token: unknown,
    ): { challengeId: string; verifier: Buffer } | null;
    protectMail(payload: {
      kind: 'RECOVERY';
      challengeId: string;
      destinationEmail: string;
      token: string;
      expiresAt: Date;
    }): Uint8Array;
  };
}

/**
 * Recovery by email for any enabled account with a confirmed address, including
 * the predefined administrators (their sessions and pending codes are
 * invalidated by the repository). The request never reveals whether the address
 * exists; the sealed mail is sent after commit by the security mail worker.
 */
export class PasswordRecoveryService {
  constructor(private readonly deps: PasswordRecoveryDependencies) {}

  async request(tx: PoolClient, email: string, at: Date): Promise<void> {
    const account =
      (await this.deps.accounts.findByNormalizedEmail(tx, email, 'JUGADOR')) ??
      (await this.deps.accounts.findByNormalizedEmail(
        tx,
        email,
        'ADMINISTRADOR',
      ));
    if (
      !account ||
      account.situacionOperativa !== 'HABILITADA' ||
      !account.correoConfirmadoEn
    )
      return;
    const challengeId = randomUUID();
    const { token, verifier } = this.deps.protection.issueRecovery(challengeId);
    await this.deps.recoveries.createRecovery(
      tx,
      {
        challengeId,
        accountId: account.id,
        notIssuedAfter: new Date(at.getTime() - RECOVERY_REISSUE_INTERVAL_MS),
        verifierHash: verifier,
        encryptedMail: this.deps.protection.protectMail({
          kind: 'RECOVERY',
          challengeId,
          destinationEmail: email,
          token,
          expiresAt: new Date(at.getTime() + 10 * 60 * 1000),
        }),
      },
      () => at,
    );
  }

  /** False for every failure (malformed, unknown, used, expired, wrong secret). */
  async reset(
    tx: PoolClient,
    token: string,
    newPasswordHash: string,
    at: Date,
  ): Promise<boolean> {
    const parsed = this.deps.protection.parseRecoveryToken(token);
    if (!parsed) return false;
    return this.deps.recoveries.reset(
      tx,
      parsed.challengeId,
      parsed.verifier,
      newPasswordHash,
      () => at,
    );
  }
}
