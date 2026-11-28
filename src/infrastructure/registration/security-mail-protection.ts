import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { ProtectedPayloadCipher } from '../../database/protected-payload.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECOVERY_DOMAIN = 'criterika:password-recovery:v1\0';
const ADMIN_DOMAIN = 'criterika:admin-login-code:v1\0';
// 16 bytes of challenge ID and 32 secret bytes, both base64url without padding.
const TOKEN = /^([A-Za-z0-9_-]{22})([A-Za-z0-9_-]{43})$/;

export type SecurityMailPayload =
  | {
      kind: 'RECOVERY';
      challengeId: string;
      destinationEmail: string;
      token: string;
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

  /** The public token is one opaque value: challenge handle plus random secret. */
  issueRecovery(challengeId: string): { token: string; verifier: Buffer } {
    const id = challengeId.toLowerCase();
    if (!UUID.test(id)) throw new RangeError('Identificador inválido.');
    const handle = Buffer.from(id.replaceAll('-', ''), 'hex').toString(
      'base64url',
    );
    const secret = randomBytes(32).toString('base64url');
    return {
      token: handle + secret,
      verifier: this.recoveryVerifier(id, secret),
    };
  }

  parseRecoveryToken(
    token: unknown,
  ): { challengeId: string; verifier: Buffer } | null {
    if (typeof token !== 'string') return null;
    const match = TOKEN.exec(token);
    if (!match) return null;
    const raw = Buffer.from(match[1], 'base64url');
    if (raw.length !== 16 || raw.toString('base64url') !== match[1])
      return null;
    const hex = raw.toString('hex');
    const challengeId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (Buffer.from(match[2], 'base64url').toString('base64url') !== match[2])
      return null;
    return {
      challengeId,
      verifier: this.recoveryVerifier(challengeId, match[2]),
    };
  }

  private recoveryVerifier(challengeId: string, secret: string): Buffer {
    return createHmac('sha256', this.key)
      .update(RECOVERY_DOMAIN)
      .update(challengeId)
      .update('\0')
      .update(secret)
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
        v.kind === 'RECOVERY' &&
        typeof v.token === 'string' &&
        TOKEN.test(v.token)
      )
        return {
          kind: 'RECOVERY',
          challengeId,
          destinationEmail: v.destinationEmail,
          token: v.token,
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
