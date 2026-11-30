import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AccountRole } from '../accounts/repositories/login-account.repository.js';
import { isPasswordPolicyValid } from './password-policy.js';
import {
  isRegistrationMailbox,
  normalizeRegistrationEmail,
} from './registration-email.js';

export { RECOVERY_REISSUE_INTERVAL_MS } from './password-recovery-limits.js';
export const RECOVERY_ACKNOWLEDGEMENT = {
  mensaje: 'Si corresponde, recibirás instrucciones en el correo indicado.',
} as const;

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

/**
 * Contract ResetPasswordInput: email, a code of exactly six ASCII digits and
 * the new password. The code is never trimmed or truncated.
 */
export function parsePasswordResetInput(body: unknown):
  | {
      ok: true;
      value: { email: string; code: string; newPassword: string };
    }
  | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join() !== 'codigo,correo,nuevaContrasena'
  )
    return { ok: false };
  const { correo, codigo, nuevaContrasena } = body as Record<string, unknown>;
  if (typeof correo !== 'string' || correo.length > 254) return { ok: false };
  const email = normalizeRegistrationEmail(correo);
  if (
    !isRegistrationMailbox(email) ||
    typeof codigo !== 'string' ||
    !/^[0-9]{6}$/.test(codigo) ||
    !isPasswordPolicyValid(nuevaContrasena)
  )
    return { ok: false };
  return {
    ok: true,
    value: { email, code: codigo, newPassword: nuevaContrasena },
  };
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
    createRecoveryCode(
      tx: PoolClient,
      input: {
        challengeId: string;
        accountId: string;
        verifierHash: Uint8Array;
        encryptedMail: (expiresAt: Date) => Uint8Array;
      },
      clock: () => Date,
    ): Promise<boolean>;
    resetWithCode(
      tx: PoolClient,
      accountId: string,
      verifierFor: (challengeId: string) => Uint8Array,
      newPasswordHash: string,
      clock: () => Date,
    ): Promise<{ kind: 'verified' } | { kind: 'invalid' }>;
  };
  protection: {
    generateRecoveryCode(): string;
    recoveryCodeVerifier(
      challengeId: string,
      accountId: string,
      code: string,
    ): Buffer;
    protectMail(payload: {
      kind: 'RECOVERY_CODE';
      challengeId: string;
      destinationEmail: string;
      code: string;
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

  /** The normalized email delimits the account; the code is never searched globally. */
  private async eligibleAccount(tx: PoolClient, email: string) {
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
      return null;
    return account;
  }

  async request(
    tx: PoolClient,
    email: string,
    clock: () => Date,
  ): Promise<void> {
    const account = await this.eligibleAccount(tx, email);
    if (!account) return;
    const challengeId = randomUUID();
    const code = this.deps.protection.generateRecoveryCode();
    await this.deps.recoveries.createRecoveryCode(
      tx,
      {
        challengeId,
        accountId: account.id,
        verifierHash: this.deps.protection.recoveryCodeVerifier(
          challengeId,
          account.id,
          code,
        ),
        // Sealed by the repository with the expiry it persists.
        encryptedMail: (expiresAt) =>
          this.deps.protection.protectMail({
            kind: 'RECOVERY_CODE',
            challengeId,
            destinationEmail: email,
            code,
            expiresAt,
          }),
      },
      clock,
    );
  }

  /** False for every failure (no account, no active code, wrong code, expired, exhausted). */
  async reset(
    tx: PoolClient,
    email: string,
    code: string,
    newPasswordHash: string,
    clock: () => Date,
  ): Promise<boolean> {
    const account = await this.eligibleAccount(tx, email);
    if (!account) return false;
    const result = await this.deps.recoveries.resetWithCode(
      tx,
      account.id,
      (challengeId) =>
        this.deps.protection.recoveryCodeVerifier(
          challengeId,
          account.id,
          code,
        ),
      newPasswordHash,
      clock,
    );
    return result.kind === 'verified';
  }
}
