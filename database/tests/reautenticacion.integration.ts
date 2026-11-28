import { randomUUID } from 'node:crypto';
import { CredentialAttemptLimiter } from '../../src/modules/auth/credential-attempt-limiter.js';
import { SessionReauthentication } from '../../src/modules/auth/session-reauthentication.js';
import { PostgresSessionIdentityRepository } from '../../src/modules/security/repositories/session-identity.repository.js';
import {
  authHarness,
  OTHER_PLAYER_ID,
  PASSWORD,
  PLAYER_ID,
} from './helpers/auth-harness.js';

const h = authHarness();
const identities = new PostgresSessionIdentityRepository();
let now = new Date();
const service = () =>
  new SessionReauthentication({
    runner: h.runner,
    identities,
    passwords: h.passwords,
    limiter: new CredentialAttemptLimiter(),
    clock: () => now,
  });
const reauth = async (token: string, password = PASSWORD, svc = service()) => {
  now = new Date();
  return svc.confirm(await h.authenticate(token), password, randomUUID());
};

beforeAll(() => h.prepare());
beforeEach(async () => {
  now = new Date();
  await h.reset();
});
afterAll(() => h.close());

it('confirma solo la sesión del token y la deja visible para el verificador', async () => {
  const a = await h.login();
  const b = await h.login();
  expect((await h.authenticate(a.accessToken)).identityConfirmedAt).toBeNull();
  const r = await reauth(a.accessToken);
  expect(r.kind).toBe('confirmed');
  expect((await h.authenticate(a.accessToken)).identityConfirmedAt).toEqual(
    now,
  );
  expect((await h.session(b.sessionId)).identidad_confirmada_en).toBeNull();
});

it('contraseña incorrecta no confirma ni cierra la sesión', async () => {
  const a = await h.login();
  const r = await reauth(a.accessToken, 'Otra-contrasena-2026');
  expect(r).toEqual({ kind: 'rejected', code: 'INVALID_CREDENTIALS' });
  const row = await h.session(a.sessionId);
  expect(row.identidad_confirmada_en).toBeNull();
  expect(row.revocada_en).toBeNull();
});

it('cinco fallos bloquean la cuenta aunque luego se envíe la correcta', async () => {
  const a = await h.login();
  const svc = service();
  for (let i = 0; i < 5; i++)
    await reauth(a.accessToken, 'Otra-contrasena-2026', svc);
  expect(await reauth(a.accessToken, PASSWORD, svc)).toMatchObject({
    kind: 'rejected',
    code: 'RATE_LIMITED',
  });
  expect((await h.session(a.sessionId)).identidad_confirmada_en).toBeNull();
});

it('una sesión revocada no se puede confirmar', async () => {
  const a = await h.login();
  const player = await h.authenticate(a.accessToken);
  await h.asOperator([
    [
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [a.sessionId],
    ],
  ]);
  now = new Date();
  const r = await service().confirm(player, PASSWORD, randomUUID());
  expect(r).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
  expect((await h.session(a.sessionId)).identidad_confirmada_en).toBeNull();
});

it('si la contraseña cambia mientras se verifica, no se confirma', async () => {
  const a = await h.login();
  const player = await h.authenticate(a.accessToken);
  const slow = {
    verify: async (password: string, encoded: string) => {
      const ok = await h.passwords.verify(password, encoded);
      await h.asOperator([
        [
          'UPDATE criterika.cuentas SET contrasena_hash=$2 WHERE id=$1',
          [PLAYER_ID, await h.passwords.hash('Nueva-contrasena-2026')],
        ],
      ]);
      return ok;
    },
  };
  const svc = new SessionReauthentication({
    runner: h.runner,
    identities,
    passwords: slow,
    limiter: new CredentialAttemptLimiter(),
    clock: () => now,
  });
  now = new Date();
  expect(await svc.confirm(player, PASSWORD, randomUUID())).toEqual({
    kind: 'rejected',
    code: 'AUTHENTICATION_REQUIRED',
  });
  expect((await h.session(a.sessionId)).identidad_confirmada_en).toBeNull();
});

it('cerrar sesión borra la confirmación y la de otra cuenta no se toca', async () => {
  const a = await h.login();
  const other = await h.login('otra@example.invalid');
  await reauth(a.accessToken);
  await reauth(other.accessToken);
  await h.runner.run(
    { requestId: randomUUID(), tipo: 'JUGADOR', actorId: PLAYER_ID },
    (tx) => h.access.revokeOwned(tx, PLAYER_ID, a.sessionId, () => new Date()),
  );
  expect((await h.session(a.sessionId)).identidad_confirmada_en).toBeNull();
  expect(
    (await h.session(other.sessionId)).identidad_confirmada_en,
  ).not.toBeNull();
  expect(OTHER_PLAYER_ID).not.toBe(PLAYER_ID);
});

it('la ventana de cinco minutos se cumple con el verificador real', async () => {
  const { hasRecentIdentity } =
    await import('../../src/modules/auth/session-reauthentication.js');
  const a = await h.login();
  await reauth(a.accessToken);
  const later = (ms: number) =>
    h.makeVerifier(() => new Date(now.getTime() + ms));
  const at = async (ms: number) => {
    const r = await later(ms).verify(`Bearer ${a.accessToken}`);
    if (!r.ok) throw new Error('token vencido');
    return hasRecentIdentity(
      r.player.identityConfirmedAt,
      new Date(now.getTime() + ms),
    );
  };
  expect(await at(60_000)).toBe(true);
  expect(await at(299_000)).toBe(true);
  // The access token lasts 15 minutes, the confirmation only 5.
  expect(await at(301_000)).toBe(false);
});
