import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { ProtectedPayloadCipher } from '../../database/protected-payload.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECOVERY_CODE_DOMAIN = 'criterika:password-recovery-code:v1\0';
const ADMIN_DOMAIN = 'criterika:admin-login-code:v1\0';
const INTAKE_CODE_DOMAIN = 'criterika:privacy-intake-code:v1\0';
const INTAKE_TOKEN_DOMAIN = 'criterika:privacy-intake-token:v1\0';
const INTAKE_VERIFIER_DOMAIN = 'criterika:privacy-intake-token-verifier:v1\0';
const EMAIL_CONFIRMATION_DOMAIN = 'criterika:email-confirmation:v1\0';
const INTAKE_TOKEN =
  /^pit1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const CONFIRMATION_TOKEN =
  /^pec1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

type CodeMail<K extends string> = {
  kind: K;
  challengeId: string;
  destinationEmail: string;
  code: string;
  expiresAt: Date;
};
export type SecurityMailPayload =
  | CodeMail<'RECOVERY_CODE'>
  | CodeMail<'ADMIN_CODE'>
  | CodeMail<'PRIVACY_INTAKE_CODE'>
  /** Never sealed: the worker creates the token right before sending it. */
  | {
      kind: 'EMAIL_CONFIRMATION';
      challengeId: string;
      destinationEmail: string;
      token: string;
      expiresAt: Date;
    };
type SealedMailPayload = Exclude<
  SecurityMailPayload,
  { kind: 'EMAIL_CONFIRMATION' }
>;
const SEALED_KINDS = ['RECOVERY_CODE', 'ADMIN_CODE', 'PRIVACY_INTAKE_CODE'];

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

  /**
   * Verifier of the privacy intake code. The intake has no account: the code
   * is bound to the challenge and to the normalized destination address.
   */
  privacyIntakeCodeVerifier(
    challengeId: string,
    email: string,
    code: string,
  ): Buffer {
    const id = challengeId.toLowerCase();
    if (!UUID.test(id) || !/^[0-9]{6}$/.test(code) || !email)
      throw new RangeError('Código inválido.');
    return createHmac('sha256', this.key)
      .update(INTAKE_CODE_DOMAIN)
      .update(id)
      .update('\0')
      .update(email)
      .update('\0ENTRADA_ARCO\0')
      .update(code)
      .digest();
  }

  private intakeSecret(credentialId: string): Buffer {
    return createHmac('sha256', this.key)
      .update(INTAKE_TOKEN_DOMAIN)
      .update(credentialId)
      .digest();
  }

  /**
   * Opaque intake token of a stored credential. It is derived from the
   * credential ID with the server key, so an idempotent replay of the
   * verification returns the same token without storing it anywhere.
   */
  privacyIntakeToken(credentialId: string): string {
    const id = credentialId.toLowerCase();
    if (!UUID.test(id)) throw new RangeError('Credencial inválida.');
    return `pit1.${id}.${this.intakeSecret(id).toString('base64url')}`;
  }

  /** What the database keeps for an intake credential; never the token. */
  privacyIntakeTokenVerifier(credentialId: string): Buffer {
    return createHmac('sha256', this.key)
      .update(INTAKE_VERIFIER_DOMAIN)
      .update(credentialId.toLowerCase())
      .digest();
  }

  /** The credential ID of an authentic token, or null. Says nothing about its state. */
  readPrivacyIntakeToken(token: unknown): string | null {
    if (typeof token !== 'string') return null;
    const match = INTAKE_TOKEN.exec(token);
    if (!match) return null;
    const presented = Buffer.from(match[2], 'base64url');
    const expected = this.intakeSecret(match[1]);
    return presented.length === expected.length &&
      timingSafeEqual(presented, expected)
      ? match[1]
      : null;
  }

  /** 256 random bits for the token of a rectified email confirmation. */
  emailConfirmationSecret(): string {
    return randomBytes(32).toString('base64url');
  }

  emailConfirmationToken(challengeId: string, secret: string): string {
    return `pec1.${challengeId.toLowerCase()}.${secret}`;
  }

  readEmailConfirmationToken(
    token: unknown,
  ): { challengeId: string; secret: string } | null {
    if (typeof token !== 'string') return null;
    const match = CONFIRMATION_TOKEN.exec(token);
    return match ? { challengeId: match[1], secret: match[2] } : null;
  }

  emailConfirmationVerifier(challengeId: string, secret: string): Buffer {
    return createHmac('sha256', this.key)
      .update(EMAIL_CONFIRMATION_DOMAIN)
      .update(challengeId.toLowerCase())
      .update('\0')
      .update(secret)
      .digest();
  }

  protectMail(payload: SealedMailPayload): Uint8Array {
    return this.box.seal(
      JSON.stringify({
        ...payload,
        expiresAt: payload.expiresAt.toISOString(),
      }),
      'security-mail:' + payload.challengeId.toLowerCase(),
    );
  }

  recoverMail(challengeId: string, sealed: Uint8Array): SealedMailPayload {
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
        typeof v.kind === 'string' &&
        SEALED_KINDS.includes(v.kind) &&
        typeof v.code === 'string' &&
        /^\d{6}$/.test(v.code)
      )
        return {
          kind: v.kind as SealedMailPayload['kind'],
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
