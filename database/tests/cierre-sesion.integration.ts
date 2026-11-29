import 'reflect-metadata';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { PublicRegistrationIdempotency } from '../../src/database/public-registration-idempotency.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import {
  RegistrationJwtSigner,
  RegistrationPasswords,
} from '../../src/infrastructure/registration/registration-crypto.js';
import { RegistrationTransactionLocks } from '../../src/infrastructure/registration/registration-transaction-locks.js';
import { RegistrationUnitOfWork } from '../../src/infrastructure/registration/registration-unit-of-work.js';
import { PostgresLoginAccountRepository } from '../../src/modules/accounts/repositories/login-account.repository.js';
import { PostgresPlayerAccountStateRepository } from '../../src/modules/accounts/repositories/player-account-state.repository.js';
import { PostgresPlayerProfileRepository } from '../../src/modules/accounts/repositories/player-profile.repository.js';
import { PlayerLoginApplication } from '../../src/modules/auth/player-login-application.js';
import { PlayerLoginService } from '../../src/modules/auth/player-login.js';
import { PlayerLogoutService } from '../../src/modules/auth/player-logout.js';
import { PlayerRefreshApplication } from '../../src/modules/auth/player-refresh-application.js';
import { PlayerRefreshService } from '../../src/modules/auth/player-refresh.js';
import { PlayerSessionView } from '../../src/modules/auth/player-session-view.js';
import { PlayerSessionVerifier } from '../../src/modules/security/player-session-verifier.js';
import { PostgresPlayerSessionRepository } from '../../src/modules/security/repositories/registration-session.repository.js';
import { PostgresSessionAccessRepository } from '../../src/modules/security/repositories/session-access.repository.js';
import { RegistrationPlayerSessionsService } from '../../src/modules/security/registration-player-sessions.service.js';

function testUrl(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Falta base local desechable.');
  const u = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(u.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(u.pathname)
  )
    throw new Error(
      'Solo se admite PostgreSQL local desechable criterika_prueba_*.',
    );
  return u;
}
const pool = new Pool({
  connectionString: testUrl('PERSISTENCE_TEST_URL').toString(),
  max: 6,
  statement_timeout: 20000,
});
const operator = new Pool({
  connectionString: testUrl('PERSISTENCE_TEST_ADMIN_URL').toString(),
  max: 2,
});
const runner = new TransactionRunner(pool);
const passwords = new RegistrationPasswords();
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signer = new RegistrationJwtSigner(
  privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  'criterika-api',
  'criterika-player',
  'player-v1',
);
const idempotency = new PublicRegistrationIdempotency(
  Buffer.alloc(32, 11),
  Buffer.alloc(32, 22),
);
const sessionRepo = new PostgresPlayerSessionRepository();
const accessRepo = new PostgresSessionAccessRepository();
const playerSessions = new RegistrationPlayerSessionsService(
  sessionRepo,
  signer,
);
const profiles = new PostgresPlayerProfileRepository();
const states = new PostgresPlayerAccountStateRepository();
const acceptances = {
  pending: async () => ({ ok: true as const, pending: false }),
};
const unitOfWork = new RegistrationUnitOfWork(
  runner,
  idempotency,
  sessionRepo,
  new RegistrationTransactionLocks({} as never, {} as never),
);
const loginApp = new PlayerLoginApplication({
  login: new PlayerLoginService({
    accounts: new PostgresLoginAccountRepository(),
    passwords,
    profiles,
    states,
    acceptances,
    sessions: playerSessions,
  }),
  idempotency,
  unitOfWork,
});
const refreshApp = new PlayerRefreshApplication({
  refresh: new PlayerRefreshService({
    sessions: accessRepo,
    access: playerSessions,
    view: new PlayerSessionView({ profiles, states, acceptances }),
  }),
  idempotency,
  unitOfWork,
});
const verifier = new PlayerSessionVerifier(
  {
    publicKey: signer.publicKey,
    issuer: 'criterika-api',
    audience: 'criterika-player',
    keyId: 'player-v1',
  },
  runner,
  accessRepo,
);
const logout = new PlayerLogoutService({ runner, sessions: accessRepo });

const ID = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const PASSWORD = 'Ejemplo-seguro-2026';
type Session = { sessionId: string; accessToken: string; refreshToken: string };
let hash: string;

async function asOperator(statements: [string, unknown[]?][]) {
  const client = await operator.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
    );
    for (const [text, params] of statements) await client.query(text, params);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
const login = async (email = 'jugador@example.invalid'): Promise<Session> => {
  const r = await loginApp.login(
    { correo: email, contrasena: PASSWORD },
    randomUUID(),
  );
  expect(r.status).toBe(200);
  return r.body as unknown as Session;
};
const authenticate = async (token: string) => {
  const r = await verifier.verify(`Bearer ${token}`);
  if (!r.ok) throw new Error('sin sesión');
  return r.player;
};
const revoked = async (id: string) =>
  (
    await operator.query(
      'SELECT revocada_en FROM criterika.sesiones WHERE id=$1',
      [id],
    )
  ).rows[0].revocada_en as Date | null;

beforeAll(async () => {
  hash = await passwords.hash(PASSWORD);
});
beforeEach(async () => {
  const { rows } = await operator.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
  );
  if (rows.length !== 54)
    throw new Error('Preparar la base desechable con migración 0001.');
  await operator.query(
    'TRUNCATE ' +
      rows
        .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
        .join(',') +
      ' CASCADE',
  );
  await operator.query(
    readFileSync(
      new URL('../fixtures/02_registro.sql', import.meta.url),
      'utf8',
    ),
  );
  const accounts: [string, string][] = [
    [ID, 'jugador@example.invalid'],
    [OTHER, 'otra@example.invalid'],
  ];
  await asOperator(
    accounts.flatMap(([id, email]) => [
      [
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
        VALUES ($1,'JUGADOR',$2,$2,$3,'Ana','Prueba','2000-01-01',now())`,
        [id, email, hash],
      ] as [string, unknown[]],
      [
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [id],
      ] as [string, unknown[]],
    ]),
  );
});
afterAll(async () => {
  await pool.end();
  await operator.end();
});

it('revoca solo la sesión del token; otras sesiones y cuentas siguen activas', async () => {
  const a = await login();
  const b = await login();
  const other = await login('otra@example.invalid');
  await logout.logout(await authenticate(a.accessToken), randomUUID());
  expect(await revoked(a.sessionId)).not.toBeNull();
  expect(await revoked(b.sessionId)).toBeNull();
  expect(await revoked(other.sessionId)).toBeNull();
  expect((await verifier.verify(`Bearer ${b.accessToken}`)).ok).toBe(true);
});

it('el token de acceso deja de autenticar de inmediato aunque no haya vencido', async () => {
  const a = await login();
  expect((await verifier.verify(`Bearer ${a.accessToken}`)).ok).toBe(true);
  await logout.logout(await authenticate(a.accessToken), randomUUID());
  expect(await verifier.verify(`Bearer ${a.accessToken}`)).toMatchObject({
    ok: false,
    code: 'AUTHENTICATION_REQUIRED',
  });
});

it('el refresh de la sesión cerrada ya no renueva', async () => {
  const a = await login();
  await logout.logout(await authenticate(a.accessToken), randomUUID());
  const r = await refreshApp.refresh(
    { refreshToken: a.refreshToken },
    randomUUID(),
  );
  expect(r.status).toBe(401);
  expect(r.body).toEqual({ code: 'AUTHENTICATION_REQUIRED' });
});

it('cerrar dos veces o en paralelo es correcto y conserva la primera fecha', async () => {
  const a = await login();
  const player = await authenticate(a.accessToken);
  await logout.logout(player, randomUUID());
  const first = await revoked(a.sessionId);
  await new Promise((r) => setTimeout(r, 20));
  await logout.logout(player, randomUUID());
  expect(await revoked(a.sessionId)).toEqual(first);

  const b = await login();
  const playerB = await authenticate(b.accessToken);
  await Promise.all(
    Array.from({ length: 4 }, () => logout.logout(playerB, randomUUID())),
  );
  expect(await revoked(b.sessionId)).not.toBeNull();
});

it('un cierre cuyo identificador de sesión no es del titular no afecta a otra cuenta', async () => {
  const a = await login();
  const other = await login('otra@example.invalid');
  const player = await authenticate(a.accessToken);
  await logout.logout({ ...player, sessionId: other.sessionId }, randomUUID());
  expect(await revoked(other.sessionId)).toBeNull();
  expect(await revoked(a.sessionId)).toBeNull();
});

it('limpia la confirmación reciente de identidad al cerrar', async () => {
  const a = await login();
  await asOperator([
    [
      'UPDATE criterika.sesiones SET identidad_confirmada_en=now() WHERE id=$1',
      [a.sessionId],
    ],
  ]);
  await logout.logout(await authenticate(a.accessToken), randomUUID());
  const row = (
    await operator.query(
      'SELECT identidad_confirmada_en FROM criterika.sesiones WHERE id=$1',
      [a.sessionId],
    )
  ).rows[0];
  expect(row.identidad_confirmada_en).toBeNull();
});
