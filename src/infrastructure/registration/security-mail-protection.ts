import { createHmac, randomInt } from 'node:crypto';
import { ProtectedPayloadCipher } from '../../database/protected-payload.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECOVERY_CODE_DOMAIN = 'criterika:password-recovery-code:v1\0';
const ADMIN_DOMAIN = 'criterika:admin-login-code:v1\0';

export type SecurityMailPayload =
  | {
      kind: 'RECOVERY_CODE';
      challengeId: string;
      destinationEmail: string;
      code: string;
      expiresAt: Date;
    }
  | {
      kind: 'ADMIN_CODE';
      challengeId: string;
      destinationEmail: string;
      code: string;
      expiresAt: Date;
    };

/**
 * Secrets of the account security mails. The verifier key stays outside the
 * database and is separated by domain from the registration codes; the mail is
 * sealed with AES-GCM bound to the challenge so it can be retried after commit.
 */
export class SecurityMailProtection {
  private readonly box: ProtectedPayloadCipher;
  private readonly key: Buffer;
  constructor(verifierKey: Uint8Array, encryptionKey: Uint8Array) {
    if (
      verifierKey.length !== 32 ||
      encryptionKey.length !== 32 ||
      Buffer.from(verifierKey).equals(Buffer.from(encryptionKey))
    )
      throw new Error('Claves de seguridad inválidas.');
    this.key = Buffer.from(verifierKey);
    this.box = new ProtectedPayloadCipher(encryptionKey);
  }

  /** Six digits from the CSPRNG, zero padded: `000042` is a valid code. */
  generateRecoveryCode(): string {
    return randomInt(1_000_000).toString().padStart(6, '0');
  }

  /**
   * Verifier of a recovery code. Six digits are enumerable, so the stored value
   * is a keyed HMAC bound to the challenge, the account and the purpose; the
   * key stays outside the database and the domain is separate from the
   * registration and administrator codes.
   */
  recoveryCodeVerifier(
    challengeId: string,
    accountId: string,
    code: string,
  ): Buffer {
    const challenge = challengeId.toLowerCase();
    const account = accountId.toLowerCase();
    if (
      !UUID.test(challenge) ||
      !UUID.test(account) ||
      !/^[0-9]{6}$/.test(code)
    )
      throw new RangeError('Código inválido.');
    return createHmac('sha256', this.key)
      .update(RECOVERY_CODE_DOMAIN)
      .update(challenge)
      .update('\0')
      .update(account)
      .update('\0RECUPERACION\0')
      .update(code)
      .digest();
  }

  generateAdminCode(): string {
    return randomInt(1_000_000).toString().padStart(6, '0');
  }

  adminCodeVerifier(challengeId: string, code: string): Buffer {
    const id = challengeId.toLowerCase();
    if (!UUID.test(id) || !/^[0-9]{6}$/.test(code))
      throw new RangeError('Código inválido.');
    return createHmac('sha256', this.key)
      .update(ADMIN_DOMAIN)
      .update(id)
      .update('\0')
      .update(code)
      .digest();
  }

  protectMail(payload: SecurityMailPayload): Uint8Array {
    return this.box.seal(
      JSON.stringify({
        ...payload,
        expiresAt: payload.expiresAt.toISOString(),
      }),
      'security-mail:' + payload.challengeId.toLowerCase(),
    );
  }

  recoverMail(challengeId: string, sealed: Uint8Array): SecurityMailPayload {
    try {
      const v = JSON.parse(
        this.box.open(sealed, 'security-mail:' + challengeId.toLowerCase()),
      ) as Record<string, unknown>;
      const expiresAt = new Date(String(v.expiresAt));
      if (
        v.challengeId !== challengeId ||
        typeof v.destinationEmail !== 'string' ||
        !Number.isFinite(expiresAt.getTime())
      )
        throw new Error();
      if (
        v.kind === 'RECOVERY_CODE' &&
        typeof v.code === 'string' &&
        /^\d{6}$/.test(v.code)
      )
        return {
          kind: 'RECOVERY_CODE',
          challengeId,
          destinationEmail: v.destinationEmail,
          code: v.code,
          expiresAt,
        };
      if (
        v.kind === 'ADMIN_CODE' &&
        typeof v.code === 'string' &&
        /^\d{6}$/.test(v.code)
      )
        return {
          kind: 'ADMIN_CODE',
          challengeId,
          destinationEmail: v.destinationEmail,
          code: v.code,
          expiresAt,
        };
      throw new Error();
    } catch {
      throw new Error('Mensaje de seguridad no recuperable.');
    }
  }
}
