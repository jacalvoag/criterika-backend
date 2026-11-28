import { randomUUID } from 'node:crypto';
import { CredentialAttemptLimiter } from '../../src/modules/auth/credential-attempt-limiter.js';
import { PlayerPasswordChangeService } from '../../src/modules/auth/player-password-change.js';
import { PostgresPasswordRepository } from '../../src/modules/auth/repositories/password.repository.js';
import { authHarness, PASSWORD, PLAYER_ID } from './helpers/auth-harness.js';

const h = authHarness();
const NEW = 'Nueva-contrasena-2026';
const service = (limiter = new CredentialAttemptLimiter()) =>
  new PlayerPasswordChangeService({
    runner: h.runner,
    credentials: new PostgresPasswordRepository(),
    sessions: h.access,
    passwords: h.passwords,
    limiter,
  });
const change = async (
  token: string,
  currentPassword: string,
  newPassword: string,
  svc = service(),
) =>
  svc.change(
    await h.authenticate(token),
    { currentPassword, newPassword },
    randomUUID(),
  );
const version = async () =>
  Number(
    (
      await h.operator.query(
        'SELECT version FROM criterika.cuentas WHERE id=$1',
        [PLAYER_ID],
      )
    ).rows[0].version,
  );

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

it('cambia la contraseña y revoca todas las sesiones, incluida la actual', async () => {
  const a = await h.login();
  const b = await h.login();
  const other = await h.login('otra@example.invalid');
  const before = await version();
  expect(await change(a.accessToken, PASSWORD, NEW)).toEqual({
    kind: 'changed',
  });
  expect(await version()).toBe(before + 1);
  expect((await h.session(a.sessionId)).revocada_en).not.toBeNull();
  expect((await h.session(b.sessionId)).revocada_en).not.toBeNull();
  expect((await h.session(other.sessionId)).revocada_en).toBeNull();
  expect((await h.verifier.verify(`Bearer ${a.accessToken}`)).ok).toBe(false);
  expect((await h.verifier.verify(`Bearer ${b.accessToken}`)).ok).toBe(false);
});

it('los refresh anteriores dejan de renovar y el nuevo acceso exige la nueva contraseña', async () => {
  const a = await h.login();
  await change(a.accessToken, PASSWORD, NEW);
  const refreshed = await h.refreshApp.refresh(
    { refreshToken: a.refreshToken },
    randomUUID(),
  );
  expect(refreshed.status).toBe(401);
  const old = await h.loginApp.login(
    { correo: 'jugador@example.invalid', contrasena: PASSWORD },
    randomUUID(),
  );
  expect(old.status).toBe(401);
  const fresh = await h.loginApp.login(
    { correo: 'jugador@example.invalid', contrasena: NEW },
    randomUUID(),
  );
  expect(fresh.status).toBe(200);
});

it('contraseña actual incorrecta o igual a la nueva: no cambia nada', async () => {
  const a = await h.login();
  const before = await version();
  expect(await change(a.accessToken, 'Otra-contrasena-2026', NEW)).toEqual({
    kind: 'rejected',
    code: 'INVALID_CREDENTIALS',
  });
  expect(await change(a.accessToken, PASSWORD, PASSWORD)).toEqual({
    kind: 'rejected',
    code: 'VALIDATION_FAILED',
  });
  expect(await version()).toBe(before);
  expect((await h.session(a.sessionId)).revocada_en).toBeNull();
  expect((await h.verifier.verify(`Bearer ${a.accessToken}`)).ok).toBe(true);
});

it('dos cambios simultáneos: solo uno se aplica y la contraseña final es de ese', async () => {
  const a = await h.login();
  const b = await h.login();
  const [first, second] = await Promise.all([
    change(a.accessToken, PASSWORD, 'Primera-contrasena-2026'),
    change(b.accessToken, PASSWORD, 'Segunda-contrasena-2026'),
  ]);
  const results = [first, second];
  expect(results.filter((r) => r.kind === 'changed')).toHaveLength(1);
  expect(results.find((r) => r.kind === 'rejected')).toMatchObject({
    code: expect.stringMatching(/STATE_CONFLICT|AUTHENTICATION_REQUIRED/),
  });
  const winner = first.kind === 'changed' ? 'Primera' : 'Segunda';
  const login = await h.loginApp.login(
    {
      correo: 'jugador@example.invalid',
      contrasena: `${winner}-contrasena-2026`,
    },
    randomUUID(),
  );
  expect(login.status).toBe(200);
});

it('si la contraseña cambió mientras se verificaba, no se pisa', async () => {
  const a = await h.login();
  const player = await h.authenticate(a.accessToken);
  const slow = {
    hash: (p: string) => h.passwords.hash(p),
    verify: async (password: string, encoded: string) => {
      const ok = await h.passwords.verify(password, encoded);
      await h.asOperator([
        [
          'UPDATE criterika.cuentas SET contrasena_hash=$2 WHERE id=$1',
          [PLAYER_ID, await h.passwords.hash('Concurrente-2026-clave')],
        ],
      ]);
      return ok;
    },
  };
  const svc = new PlayerPasswordChangeService({
    runner: h.runner,
    credentials: new PostgresPasswordRepository(),
    sessions: h.access,
    passwords: slow,
    limiter: new CredentialAttemptLimiter(),
  });
  expect(
    await svc.change(
      player,
      { currentPassword: PASSWORD, newPassword: NEW },
      randomUUID(),
    ),
  ).toEqual({ kind: 'rejected', code: 'STATE_CONFLICT' });
  const login = await h.loginApp.login(
    { correo: 'jugador@example.invalid', contrasena: 'Concurrente-2026-clave' },
    randomUUID(),
  );
  expect(login.status).toBe(200);
});

it('sesión revocada entre la verificación y la escritura: no cambia la contraseña', async () => {
  const a = await h.login();
  const player = await h.authenticate(a.accessToken);
  const slow = {
    hash: (p: string) => h.passwords.hash(p),
    verify: async (password: string, encoded: string) => {
      const ok = await h.passwords.verify(password, encoded);
      await h.asOperator([
        [
          'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
          [a.sessionId],
        ],
      ]);
      return ok;
    },
  };
  const before = await version();
  const svc = new PlayerPasswordChangeService({
    runner: h.runner,
    credentials: new PostgresPasswordRepository(),
    sessions: h.access,
    passwords: slow,
    limiter: new CredentialAttemptLimiter(),
    clock: () => new Date(Date.now() + 1000),
  });
  expect(
    await svc.change(
      player,
      { currentPassword: PASSWORD, newPassword: NEW },
      randomUUID(),
    ),
  ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
  expect(await version()).toBe(before);
});

it('un jugador no puede cambiar la contraseña de otra cuenta', async () => {
  const a = await h.login();
  await change(a.accessToken, PASSWORD, NEW);
  const otherLogin = await h.loginApp.login(
    { correo: 'otra@example.invalid', contrasena: PASSWORD },
    randomUUID(),
  );
  expect(otherLogin.status).toBe(200);
});
