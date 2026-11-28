import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import {
  verifyAccessToken,
  verifyPlayerAccessToken,
  type PlayerAccessTokenKey,
} from './player-access-token.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const issuedAt = new Date('2026-11-28T12:00:00Z');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const signer = new RegistrationJwtSigner(pem, 'criterika', 'app', 'k1');
const key: PlayerAccessTokenKey = {
  publicKey: signer.publicKey,
  issuer: 'criterika',
  audience: 'app',
  keyId: 'k1',
};
const at = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000);
const issued = () =>
  signer.signPlayerAccess({
    accountId,
    sessionId,
    issuedAt,
    expiresInSeconds: 900,
  });

const iat = Math.floor(issuedAt.getTime() / 1000);
const baseClaims = {
  iss: 'criterika',
  aud: 'app',
  sub: accountId,
  sid: sessionId,
  rol: 'JUGADOR',
  iat,
  exp: iat + 900,
};
function forge(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  privateKey: KeyObject = rsa.privateKey,
) {
  const encode = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString('base64url');
  const input =
    encode({ alg: 'RS256', typ: 'JWT', kid: 'k1', ...header }) +
    '.' +
    encode({ ...baseClaims, ...claims });
  return (
    input +
    '.' +
    sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')
  );
}
const reason = (token: unknown, now = at(1)) => {
  const result = verifyPlayerAccessToken(token, key, now);
  return result.ok ? 'OK' : result.reason;
};

describe('verifyPlayerAccessToken', () => {
  it('acepta el token emitido por el registro y entrega cuenta y sesión', () => {
    expect(verifyPlayerAccessToken(issued(), key, at(1))).toEqual({
      ok: true,
      accountId,
      sessionId,
      issuedAt,
      expiresAt: at(900),
    });
  });

  it('rechaza la firma de otra llave', () => {
    expect(reason(forge({}, {}, other.privateKey))).toBe('INVALID_SIGNATURE');
  });

  it('rechaza un payload alterado aunque conserve la firma original', () => {
    const [header, , signature] = issued().split('.');
    const altered = Buffer.from(
      JSON.stringify({ ...baseClaims, sub: sessionId }),
    ).toString('base64url');
    expect(reason(`${header}.${altered}.${signature}`)).toBe(
      'INVALID_SIGNATURE',
    );
  });

  it('rechaza una firma alterada o vacía', () => {
    const [header, body, signature] = issued().split('.');
    const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
    expect(reason(`${header}.${body}.${flipped}`)).toBe('INVALID_SIGNATURE');
    expect(reason(`${header}.${body}.`)).toBe('MALFORMED');
  });

  it('rechaza algoritmos distintos de RS256, incluido none', () => {
    expect(reason(forge({}, { alg: 'HS256' }))).toBe('UNSUPPORTED_ALGORITHM');
    expect(reason(forge({}, { alg: 'none' }))).toBe('UNSUPPORTED_ALGORITHM');
    expect(reason(forge({}, { crit: ['exp'] }))).toBe('UNSUPPORTED_ALGORITHM');
  });

  it('rechaza un kid incorrecto o ausente', () => {
    expect(reason(forge({}, { kid: 'k2' }))).toBe('UNKNOWN_KEY');
    expect(reason(forge({}, { kid: undefined }))).toBe('UNKNOWN_KEY');
  });

  it('rechaza emisor incorrecto', () => {
    expect(reason(forge({ iss: 'otro' }))).toBe('INVALID_ISSUER');
  });

  it('rechaza audiencia incorrecta o en arreglo', () => {
    expect(reason(forge({ aud: 'admin' }))).toBe('INVALID_AUDIENCE');
    expect(reason(forge({ aud: ['app'] }))).toBe('INVALID_AUDIENCE');
  });

  it('rechaza un rol distinto de JUGADOR', () => {
    expect(reason(forge({ rol: 'ADMINISTRADOR' }))).toBe('INVALID_ROLE');
    expect(reason(forge({ rol: undefined }))).toBe('INVALID_ROLE');
  });

  it('rechaza el token vencido en el instante exacto de exp', () => {
    expect(reason(issued(), at(899))).toBe('OK');
    expect(reason(issued(), at(900))).toBe('EXPIRED');
    expect(reason(issued(), at(5000))).toBe('EXPIRED');
  });

  it('rechaza un iat futuro según el reloj del servidor', () => {
    expect(reason(issued(), at(-1))).toBe('NOT_YET_VALID');
  });

  it('rechaza vigencias mayores de 15 minutos y claims inválidos', () => {
    expect(reason(forge({ exp: iat + 901 }))).toBe('INVALID_CLAIMS');
    expect(reason(forge({ exp: iat }))).toBe('INVALID_CLAIMS');
    expect(reason(forge({ iat: '1' }))).toBe('INVALID_CLAIMS');
    expect(reason(forge({ sub: 'cuenta' }))).toBe('INVALID_CLAIMS');
    expect(reason(forge({ sid: undefined }))).toBe('INVALID_CLAIMS');
  });

  it('rechaza estructuras que no son JWT', () => {
    expect(reason(undefined)).toBe('MALFORMED');
    expect(reason('a.b')).toBe('MALFORMED');
    expect(reason('a.b.c.d')).toBe('MALFORMED');
    expect(reason('x'.repeat(5000))).toBe('MALFORMED');
    expect(reason('e30.e30.$$$')).toBe('MALFORMED');
  });
});

describe('tokens de administrador y de jugador no se intercambian', () => {
  const adminKey: PlayerAccessTokenKey = {
    ...key,
    audience: 'criterika-admin',
  };
  const adminSigner = new RegistrationJwtSigner(pem, 'criterika', 'app', 'k1');
  const adminToken = () =>
    adminSigner.signAdminAccess({
      accountId,
      sessionId,
      issuedAt,
      expiresInSeconds: 900,
    });

  it('el token de administrador se acepta solo como administrador y con su audiencia', () => {
    expect(
      verifyAccessToken(adminToken(), adminKey, at(10), 'ADMINISTRADOR'),
    ).toMatchObject({
      ok: true,
      accountId,
      sessionId,
    });
    expect(
      verifyAccessToken(adminToken(), adminKey, at(10), 'JUGADOR'),
    ).toEqual({
      ok: false,
      reason: 'INVALID_ROLE',
    });
    expect(verifyPlayerAccessToken(adminToken(), key, at(10))).toEqual({
      ok: false,
      reason: 'INVALID_AUDIENCE',
    });
  });
  it('el token de jugador no abre rutas de administrador', () => {
    expect(
      verifyAccessToken(issued(), adminKey, at(10), 'ADMINISTRADOR'),
    ).toEqual({
      ok: false,
      reason: 'INVALID_AUDIENCE',
    });
    expect(verifyAccessToken(issued(), key, at(10), 'ADMINISTRADOR')).toEqual({
      ok: false,
      reason: 'INVALID_ROLE',
    });
  });
  it('rechaza audiencias iguales en el firmador', () => {
    expect(
      () => new RegistrationJwtSigner(pem, 'i', 'misma', 'k', 'misma'),
    ).toThrow();
  });
});
