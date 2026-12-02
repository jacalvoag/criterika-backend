import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { ProtectedPayloadCipher } from '../../database/protected-payload.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECOVERY_CODE_DOMAIN = 'criterika:password-recovery-code:v1\0';
const ADMIN_DOMAIN = 'criterika:admin-login-code:v1\0';
const INTAKE_CODE_DOMAIN = 'criterika:privacy-intake-code:v1\0';
const INTAKE_TOKEN_DOMAIN = 'criterika:privacy-intake-token:v1\0';
const INTAKE_VERIFIER_DOMAIN = 'criterika:privacy-intake-token-verifier:v1\0';
const INTAKE_TOKEN =
  /^pit1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const EMAIL_TOKEN_DOMAIN = 'criterika:email-rectification-token:v1\0';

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
  | {
      kind: 'EMAIL_RECTIFICATION';
      challengeId: string;
      destinationEmail: string;
      token: string;
      expiresAt: Date;
    };
type SealedMailPayload = SecurityMailPayload;
const SEALED_KINDS = ['RECOVERY_CODE', 'ADMIN_CODE', 'PRIVACY_INTAKE_CODE'];

/** Body of a privacy notice. It names the case, never its private text or any secret. */
export interface PrivacyNoticePayload {
  tipo: 'MENSAJE' | 'AMPLIACION' | 'RESOLUCION';
  destinationEmail: string;
  folio: string;
  /** Resolution result or the new deadline; both are already visible to the holder. */
  detalle: string | null;
}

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

  /**
   * One-use token that confirms the new address of an approved rectification:
   * the challenge it opens, a dot and 256 bits from the CSPRNG. The challenge
   * identifies the row; the secret part is never stored, only its keyed digest.
   */
  generateEmailRectificationToken(challengeId: string): string {
    return `${challengeId.toLowerCase()}.${randomBytes(32).toString('base64url')}`;
  }

  /** Splits a token into its challenge and checks its shape; nothing else is learned from it. */
  parseEmailRectificationToken(token: string): { challengeId: string } | null {
    const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token);
    return match && UUID.test(match[1]!) ? { challengeId: match[1]! } : null;
  }

  emailRectificationVerifier(challengeId: string, token: string): Buffer {
    const id = challengeId.toLowerCase();
    if (!UUID.test(id) || token.length < 32 || token.length > 4096)
      throw new RangeError('Token inválido.');
    return createHmac('sha256', this.key)
      .update(EMAIL_TOKEN_DOMAIN)
      .update(id)
      .update('\0')
      .update(token)
      .digest();
  }

  /** Seals the content-free body of a privacy notice, bound to its task id. */
  protectNotice(id: string, payload: PrivacyNoticePayload): Uint8Array {
    return this.box.seal(
      JSON.stringify(payload),
      'privacy-notice:' + id.toLowerCase(),
    );
  }

  recoverNotice(id: string, sealed: Uint8Array): PrivacyNoticePayload {
    try {
      const v = JSON.parse(
        this.box.open(sealed, 'privacy-notice:' + id.toLowerCase()),
      ) as Record<string, unknown>;
      if (
        !['MENSAJE', 'AMPLIACION', 'RESOLUCION'].includes(String(v.tipo)) ||
        typeof v.destinationEmail !== 'string' ||
        typeof v.folio !== 'string' ||
        (v.detalle !== null && typeof v.detalle !== 'string')
      )
        throw new Error();
      return v as unknown as PrivacyNoticePayload;
    } catch {
      throw new Error('Aviso no recuperable.');
    }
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
          kind: v.kind as
            'RECOVERY_CODE' | 'ADMIN_CODE' | 'PRIVACY_INTAKE_CODE',
          challengeId,
          destinationEmail: v.destinationEmail,
          code: v.code,
          expiresAt,
        };
      if (
        v.kind === 'EMAIL_RECTIFICATION' &&
        typeof v.token === 'string' &&
        v.token.length >= 32 &&
        v.token.length <= 4096
      )
        return {
          kind: 'EMAIL_RECTIFICATION',
          challengeId,
          destinationEmail: v.destinationEmail,
          token: v.token,
          expiresAt,
        };
      throw new Error();
    } catch {
      throw new Error('Mensaje de seguridad no recuperable.');
    }
  }
}
