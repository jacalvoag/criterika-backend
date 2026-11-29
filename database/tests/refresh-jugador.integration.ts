import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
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
import { PlayerRefreshApplication } from '../../src/modules/auth/player-refresh-application.js';
import { PlayerRefreshService } from '../../src/modules/auth/player-refresh.js';
import { PlayerSessionView } from '../../src/modules/auth/player-session-view.js';
import { verifyPlayerAccessToken } from '../../src/modules/security/player-access-token.js';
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
  max: 8,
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
const tokenKey = {
  publicKey: signer.publicKey,
  issuer: 'criterika-api',
  audience: 'criterika-player',
  keyId: 'player-v1',
};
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

const ID = '00000000-0000-4000-8000-0000000000b1';
const PASSWORD = 'Ejemplo-seguro-2026';
const credentials = { correo: 'jugador@example.invalid', contrasena: PASSWORD };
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
const count = async (table: string, where = 'true') =>
  Number(
    (
      await operator.query(
        `SELECT count(*) FROM criterika.${table} WHERE ${where}`,
      )
    ).rows[0].count,
  );
const refresh = (token: string, key = randomUUID()) =>
  refreshApp.refresh({ refreshToken: token }, key);
type Session = {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  sessionExpiresAt: string;
  accessExpiresIn: number;
};
async function login(): Promise<Session> {
  const r = await loginApp.login(credentials, randomUUID());
  expect(r.status).toBe(200);
  return r.body as unknown as Session;
}
const sessionRow = async (id: string) =>
  (await operator.query('SELECT * FROM criterika.sesiones WHERE id=$1', [id]))
    .rows[0];
const sha = (t: string) => createHash('sha256').update(t, 'ascii').digest();

it('rechaza el refresh vencido al obtener los bloqueos y conserva el verificador', async () => {
  const first = await login();
  const before = await sessionRow(first.sessionId);
  const service = new PlayerRefreshService({
    sessions: accessRepo,
    access: playerSessions,
    view: new PlayerSessionView({ profiles, states, acceptances }),
  });
  const expires = new Date(first.sessionExpiresAt);
  const result = await runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) =>
      service.refresh(
        tx,
        first.refreshToken,
        new Date(expires.getTime() - 2000),
        () => expires,
      ),
  );
  expect(result).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
  expect((await sessionRow(first.sessionId)).refresh_hash).toEqual(
    before.refresh_hash,
  );
});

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
  await asOperator([
    [
      `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
      VALUES ($1,'JUGADOR','jugador@example.invalid','jugador@example.invalid',$2,'Ana','Prueba','2000-01-01',now())`,
      [ID, hash],
    ],
    ['INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)', [ID]],
  ]);
});
afterAll(async () => {
  await pool.end();
  await operator.end();
});

it('rota el refresh, conserva el vencimiento absoluto y emite un acceso verificable', async () => {
  const first = await login();
  const before = await sessionRow(first.sessionId);
  const r = await refresh(first.refreshToken);
  expect(r.status).toBe(200);
  expect(r.replayed).toBe(false);
  const next = r.body as unknown as Session;
  expect(next.sessionId).toBe(first.sessionId);
  expect(next.refreshToken).not.toBe(first.refreshToken);
  expect(next.sessionExpiresAt).toBe(first.sessionExpiresAt);
  expect(next.accessExpiresIn).toBe(900);
  expect(
    verifyPlayerAccessToken(next.accessToken, tokenKey, new Date()),
  ).toMatchObject({ ok: true, accountId: ID, sessionId: first.sessionId });
  const after = await sessionRow(first.sessionId);
  expect(after.expira_en).toEqual(before.expira_en);
  expect(Buffer.from(after.refresh_hash)).toEqual(sha(next.refreshToken));
  expect(Buffer.from(after.refresh_anterior_hash)).toEqual(
    sha(first.refreshToken),
  );
  expect(await count('sesiones')).toBe(1);
});

it('la misma clave y el mismo token recuperan la respuesta sin rotar de nuevo', async () => {
  const first = await login();
  const key = randomUUID();
  const a = await refresh(first.refreshToken, key);
  const b = await refresh(first.refreshToken, key);
  expect(b).toEqual({ ...a, replayed: true });
  const row = await sessionRow(first.sessionId);
  expect(Buffer.from(row.refresh_hash)).toEqual(
    sha((a.body as unknown as Session).refreshToken),
  );
  expect(await count('sesiones', 'revocada_en IS NOT NULL')).toBe(0);
});

it('el token anterior con otra clave es reutilización: revoca la sesión', async () => {
  const first = await login();
  const rotated = (await refresh(first.refreshToken))
    .body as unknown as Session;
  const reuse = await refresh(first.refreshToken);
  expect(reuse.status).toBe(401);
  expect(reuse.body).toEqual({ code: 'REFRESH_REUSED' });
  expect((await sessionRow(first.sessionId)).revocada_en).not.toBeNull();
  // The legitimate holder of the latest token is also cut off.
  const after = await refresh(rotated.refreshToken);
  expect(after.status).toBe(401);
  expect(after.body).toEqual({ code: 'AUTHENTICATION_REQUIRED' });
});

it('la reutilización queda confirmada aunque se repita la misma clave', async () => {
  const first = await login();
  await refresh(first.refreshToken);
  const key = randomUUID();
  const a = await refresh(first.refreshToken, key);
  const b = await refresh(first.refreshToken, key);
  expect(a.body).toEqual({ code: 'REFRESH_REUSED' });
  expect(b).toEqual({ ...a, replayed: true });
});

it('un token desconocido o con forma inválida no revoca nada', async () => {
  const first = await login();
  const unknown = await refresh('u'.repeat(43));
  expect(unknown.status).toBe(401);
  expect(unknown.body).toEqual({ code: 'AUTHENTICATION_REQUIRED' });
  expect((await refresh('corto')).status).toBe(422);
  expect(await refreshApp.refresh({}, randomUUID())).toMatchObject({
    status: 422,
  });
  expect(await refresh(first.refreshToken)).toMatchObject({ status: 200 });
  expect(await count('sesiones', 'revocada_en IS NOT NULL')).toBe(0);
});

it('sesión revocada, vencida o cuenta en cancelación no renuevan', async () => {
  const revoked = await login();
  await asOperator([
    [
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [revoked.sessionId],
    ],
  ]);
  expect((await refresh(revoked.refreshToken)).body).toEqual({
    code: 'AUTHENTICATION_REQUIRED',
  });

  const expired = await login();
  await asOperator([
    [
      "UPDATE criterika.sesiones SET creada_en=now()-interval '31 days', expira_en=now()-interval '1 day' WHERE id=$1",
      [expired.sessionId],
    ],
  ]);
  expect((await refresh(expired.refreshToken)).status).toBe(401);

  const cancelling = await login();
  await asOperator([
    [
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [ID],
    ],
  ]);
  expect((await refresh(cancelling.refreshToken)).status).toBe(401);
  expect((await sessionRow(cancelling.sessionId)).revocada_en).toBeNull();
});

it('no acepta el refresh de una sesión de administrador', async () => {
  const token = 'a'.repeat(43);
  await asOperator([
    [
      `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
      VALUES ('00000000-0000-4000-8000-0000000000b3','00000000-0000-4000-8000-000000000001',$1,now(),now()+interval '8 hours')`,
      [sha(token)],
    ],
  ]);
  const r = await refresh(token);
  expect(r.body).toEqual({ code: 'AUTHENTICATION_REQUIRED' });
  expect(
    (await sessionRow('00000000-0000-4000-8000-0000000000b3'))
      .refresh_anterior_hash,
  ).toBeNull();
});

it('el acceso nunca supera el tiempo restante de la sesión', async () => {
  const first = await login();
  await asOperator([
    [
      "UPDATE criterika.sesiones SET creada_en=now()-interval '29 days', expira_en=now()+interval '120 seconds' WHERE id=$1",
      [first.sessionId],
    ],
  ]);
  const r = await refresh(first.refreshToken);
  expect(r.status).toBe(200);
  const body = r.body as unknown as Session;
  expect(body.accessExpiresIn).toBeGreaterThan(100);
  expect(body.accessExpiresIn).toBeLessThanOrEqual(120);
  const claims = verifyPlayerAccessToken(
    body.accessToken,
    tokenKey,
    new Date(),
  );
  if (!claims.ok) throw new Error('token inválido');
  expect(claims.expiresAt.getTime()).toBeLessThanOrEqual(
    new Date(body.sessionExpiresAt).getTime(),
  );
});

it('con menos de un segundo de sesión no emite un acceso', async () => {
  const first = await login();
  await asOperator([
    [
      "UPDATE criterika.sesiones SET creada_en=now()-interval '29 days', expira_en=now()+interval '300 milliseconds' WHERE id=$1",
      [first.sessionId],
    ],
  ]);
  const r = await refresh(first.refreshToken);
  expect(r.status).toBe(401);
});

it('dos renovaciones simultáneas con el mismo token y distintas claves: una rota y la otra revoca', async () => {
  const first = await login();
  const results = await Promise.all([
    refresh(first.refreshToken),
    refresh(first.refreshToken),
  ]);
  const statuses = results.map((r) => r.status).sort();
  expect(statuses).toEqual([200, 401]);
  const rejected = results.find((r) => r.status === 401)!;
  expect(rejected.body).toEqual({ code: 'REFRESH_REUSED' });
  expect((await sessionRow(first.sessionId)).revocada_en).not.toBeNull();
});

it('la misma clave y token en paralelo produce una sola rotación', async () => {
  const first = await login();
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => refresh(first.refreshToken, key)),
  );
  for (const r of results) expect([200, 409]).toContain(r.status);
  expect(results.some((r) => r.status === 200)).toBe(true);
  const ok = results.filter((r) => r.status === 200 && !r.replayed);
  expect(ok).toHaveLength(1);
  expect(await count('sesiones', 'revocada_en IS NOT NULL')).toBe(0);
});

it('una cadena de renovaciones mantiene una sola sesión y avanza el verificador', async () => {
  let current = await login();
  const sessionId = current.sessionId;
  for (let i = 0; i < 4; i += 1) {
    const r = await refresh(current.refreshToken);
    expect(r.status).toBe(200);
    current = r.body as unknown as Session;
  }
  expect(await count('sesiones')).toBe(1);
  expect(Buffer.from((await sessionRow(sessionId)).refresh_hash)).toEqual(
    sha(current.refreshToken),
  );
});

it('la clave vencida de un refresh no crea otra rotación', async () => {
  const first = await login();
  const key = randomUUID();
  await refresh(first.refreshToken, key);
  await operator.query(
    `UPDATE criterika.controles_idempotencia SET creado_en=now()-interval '30 hours', expira_en=now()-interval '10 hours' WHERE ruta_normalizada='/api/v1/auth/refresh'`,
  );
  const again = await refresh(first.refreshToken, key);
  expect(again.status).toBe(409);
  expect(again.body).toEqual({ code: 'STATE_CONFLICT' });
});

it('la respuesta repetida se rechaza si la sesión se revocó entre tanto', async () => {
  const first = await login();
  const key = randomUUID();
  const a = await refresh(first.refreshToken, key);
  await asOperator([
    [
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [first.sessionId],
    ],
  ]);
  const b = await refresh(first.refreshToken, key);
  expect(a.status).toBe(200);
  expect(b.status).toBe(403);
  expect(b.body).toEqual({ code: 'OPERATION_FORBIDDEN' });
});

it('no deja tokens en claro en la base', async () => {
  const first = await login();
  const second = (await refresh(first.refreshToken)).body as unknown as Session;
  const dump = JSON.stringify(
    (await operator.query('SELECT * FROM criterika.controles_idempotencia'))
      .rows,
  );
  for (const t of [first.refreshToken, second.refreshToken, second.accessToken])
    expect(dump).not.toContain(t);
});
