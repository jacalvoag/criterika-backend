import { mailSettings } from './mail-settings.js';
import { readFileSync } from 'node:fs';

/** Validated only when registration dependencies are activated. Never echoes values. */
export function registrationSettings(env: Record<string, unknown>) {
  const required = (name: string): string => {
    const v = env[name];
    if (typeof v !== 'string' || v.trim() === '')
      throw new Error(`Configuración inválida: ${name}.`);
    return v;
  };
  const key = (name: string): Buffer => {
    const s = required(name);
    const b = Buffer.from(s, 'base64');
    if (
      !/^[A-Za-z0-9+/]{43}=$/.test(s) ||
      b.length !== 32 ||
      b.toString('base64') !== s
    )
      throw new Error(`Configuración inválida: ${name}.`);
    return b;
  };
  const optionalText = (name: string) =>
    typeof env[name] === 'string' ? env[name].trim() : '';
  const keys = {
    idempotencyHmac: key('IDEMPOTENCY_HMAC_KEY_BASE64'),
    idempotencyEncryption: key('IDEMPOTENCY_ENCRYPTION_KEY_BASE64'),
    codeVerifier: key('REGISTRATION_CODE_HMAC_KEY_BASE64'),
    mailEncryption: key('REGISTRATION_MAIL_KEY_BASE64'),
  };
  if (new Set(Object.values(keys).map((k) => k.toString('hex'))).size !== 4)
    throw new Error('Se requieren claves independientes para registro.');
  let jwtPrivateKey: string;
  try {
    jwtPrivateKey = readFileSync(required('JWT_PRIVATE_KEY_FILE'), 'utf8');
  } catch {
    throw new Error('Configuración inválida: JWT_PRIVATE_KEY_FILE.');
  }
  const mail = mailSettings(env);
  if (
    (optionalText('JWT_ADMIN_AUDIENCE') || 'criterika-admin') ===
    required('JWT_AUDIENCE')
  )
    throw new Error('Configuración inválida: JWT_ADMIN_AUDIENCE.');
  return {
    ...keys,
    jwtPrivateKey,
    jwtIssuer: required('JWT_ISSUER'),
    jwtAudience: required('JWT_AUDIENCE'),
    jwtAdminAudience: optionalText('JWT_ADMIN_AUDIENCE') || 'criterika-admin',
    jwtKeyId: required('JWT_KEY_ID'),
    adminPanelOrigins: adminPanelOrigins(optionalText('ADMIN_PANEL_ORIGINS')),
    ...mail,
    privacy: {
      responsibleName: optionalText('PRIVACY_RESPONSIBLE_NAME'),
      contactEmail: optionalText('PRIVACY_CONTACT_EMAIL'),
      postalAddress: optionalText('PRIVACY_POSTAL_ADDRESS'),
      /** GET /privacy/help answers 503 until both are configured. */
      identityInstructions: optionalText('PRIVACY_IDENTITY_INSTRUCTIONS'),
      retentionPolicyUrl: optionalText('PRIVACY_RETENTION_POLICY_URL'),
      /** Optional HTTPS link of the rectified email confirmation; the token goes in its fragment. */
      emailConfirmationUrl: httpsUrl(
        optionalText('PRIVACY_EMAIL_CONFIRMATION_URL'),
        'PRIVACY_EMAIL_CONFIRMATION_URL',
      ),
    },
    registrationTimeZone: 'Etc/UTC' as const,
    leapDayAnniversary: 'FEBRUARY_28' as const,
  };
}
export type RegistrationSettings = ReturnType<typeof registrationSettings>;

/** Exact origins (scheme://host[:port], no path) allowed to call the cookie-based administrator routes. */
function adminPanelOrigins(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  const origins = raw.split(',').map((o) => o.trim());
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error('Configuración inválida: ADMIN_PANEL_ORIGINS.');
    }
    if (
      !/^https?:$/.test(parsed.protocol) ||
      parsed.origin !== origin ||
      origin.length > 200
    )
      throw new Error('Configuración inválida: ADMIN_PANEL_ORIGINS.');
  }
  return [...new Set(origins)];
}

/** HTTPS page or the app scheme; no fragment, since the token is appended as one. */
function httpsUrl(raw: string, name: string): string | undefined {
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Configuración inválida: ${name}.`);
  }
  if (
    !['https:', 'criterika:'].includes(parsed.protocol) ||
    parsed.hash ||
    raw.includes('#') ||
    parsed.username ||
    parsed.password ||
    raw.length > 300
  )
    throw new Error(`Configuración inválida: ${name}.`);
  return raw;
}
