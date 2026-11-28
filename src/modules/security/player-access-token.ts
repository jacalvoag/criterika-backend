import { verify, type KeyObject } from 'node:crypto';

/** Contract: player access bearer lasts at most 15 minutes. */
export const PLAYER_ACCESS_MAX_LIFETIME_SECONDS = 900;
const MAX_TOKEN_LENGTH = 4096;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PlayerAccessTokenKey {
  readonly publicKey: KeyObject;
  readonly issuer: string;
  readonly audience: string;
  readonly keyId: string;
}

/** Internal reasons for tests and diagnostics; never sent to the client. */
export type PlayerAccessTokenRejection =
  | 'MALFORMED'
  | 'UNSUPPORTED_ALGORITHM'
  | 'UNKNOWN_KEY'
  | 'INVALID_SIGNATURE'
  | 'INVALID_ISSUER'
  | 'INVALID_AUDIENCE'
  | 'INVALID_ROLE'
  | 'INVALID_CLAIMS'
  | 'NOT_YET_VALID'
  | 'EXPIRED';

export type PlayerAccessTokenResult =
  | {
      ok: true;
      accountId: string;
      sessionId: string;
      issuedAt: Date;
      expiresAt: Date;
    }
  | { ok: false; reason: PlayerAccessTokenRejection };

function decodeJson(segment: string): Record<string, unknown> | null {
  if (!BASE64URL.test(segment)) return null;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(segment, 'base64url').toString('utf8'),
    );
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const isSeconds = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * Verifies a player access JWT signed by RegistrationJwtSigner.
 * Signature is checked before any claim is trusted. Validity of the token does
 * not replace the session lookup: callers must still confirm the session.
 */
export function verifyPlayerAccessToken(
  token: unknown,
  key: PlayerAccessTokenKey,
  now: Date,
): PlayerAccessTokenResult {
  return verifyAccessToken(token, key, now, 'JUGADOR');
}

/**
 * Same checks for any role. The key carries the audience of that role: player
 * and administrator tokens differ in audience and `rol`, so one never opens
 * the other's routes.
 */
export function verifyAccessToken(
  token: unknown,
  key: PlayerAccessTokenKey,
  now: Date,
  role: 'JUGADOR' | 'ADMINISTRADOR',
): PlayerAccessTokenResult {
  if (!Number.isFinite(now.getTime()))
    throw new RangeError('Instante de verificación inválido.');
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH)
    return { ok: false, reason: 'MALFORMED' };
  const parts = token.split('.');
  if (parts.length !== 3 || !BASE64URL.test(parts[2]))
    return { ok: false, reason: 'MALFORMED' };
  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  const header = decodeJson(encodedHeader);
  if (!header) return { ok: false, reason: 'MALFORMED' };
  if (header.alg !== 'RS256' || header.typ !== 'JWT' || 'crit' in header)
    return { ok: false, reason: 'UNSUPPORTED_ALGORITHM' };
  if (header.kid !== key.keyId) return { ok: false, reason: 'UNKNOWN_KEY' };

  const signature = Buffer.from(encodedSignature, 'base64url');
  if (
    signature.toString('base64url') !== encodedSignature ||
    !verify(
      'RSA-SHA256',
      Buffer.from(encodedHeader + '.' + encodedPayload),
      key.publicKey,
      signature,
    )
  )
    return { ok: false, reason: 'INVALID_SIGNATURE' };

  const claims = decodeJson(encodedPayload);
  if (!claims) return { ok: false, reason: 'MALFORMED' };
  if (claims.iss !== key.issuer) return { ok: false, reason: 'INVALID_ISSUER' };
  if (claims.aud !== key.audience)
    return { ok: false, reason: 'INVALID_AUDIENCE' };
  if (claims.rol !== role) return { ok: false, reason: 'INVALID_ROLE' };
  const { sub, sid, iat, exp } = claims;
  if (
    typeof sub !== 'string' ||
    !UUID.test(sub) ||
    typeof sid !== 'string' ||
    !UUID.test(sid) ||
    !isSeconds(iat) ||
    !isSeconds(exp) ||
    exp <= iat ||
    exp - iat > PLAYER_ACCESS_MAX_LIFETIME_SECONDS
  )
    return { ok: false, reason: 'INVALID_CLAIMS' };

  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (iat > nowSeconds) return { ok: false, reason: 'NOT_YET_VALID' };
  if (nowSeconds >= exp) return { ok: false, reason: 'EXPIRED' };
  return {
    ok: true,
    accountId: sub.toLowerCase(),
    sessionId: sid.toLowerCase(),
    issuedAt: new Date(iat * 1000),
    expiresAt: new Date(exp * 1000),
  };
}
