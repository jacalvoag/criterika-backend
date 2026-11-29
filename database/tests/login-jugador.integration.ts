import { PostgresIdempotencyRetentionRepository } from '../../src/modules/system/repositories/idempotency-retention.repository.js';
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
import { PostgresPlayerSessionRepository } from '../../src/modules/security/repositories/registration-session.repository.js';
import { verifyPlayerAccessToken } from '../../src/modules/security/player-access-token.js';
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
let pendingAcceptance = false;
const service = new PlayerLoginService({
  accounts: new PostgresLoginAccountRepository(),
  passwords,
  profiles: new PostgresPlayerProfileRepository(),
  states: new PostgresPlayerAccountStateRepository(),
  acceptances: {
    pending: async () => ({ ok: true, pending: pendingAcceptance }),
  },
  sessions: new RegistrationPlayerSessionsService(sessionRepo, signer),
});
const app = new PlayerLoginApplication({
  login: service,
  idempotency,
  unitOfWork: new RegistrationUnitOfWork(
    runner,
    idempotency,
    sessionRepo,
    // The login route must not touch registration or legal locks.
    new RegistrationTransactionLocks({} as never, {} as never),
  ),
});

const ID = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'Ejemplo-seguro-2026';
const body = { correo: 'Jugador@Example.invalid', contrasena: PASSWORD };
let hash: string;

beforeAll(async () => {
  hash = await passwords.hash(PASSWORD);
});
beforeEach(async () => {
  pendingAcceptance = false;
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
async function asOperator(statements: [string, unknown[]?][]): Promise<void> {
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
const count = async (table: string) =>
  Number(
    (await operator.query(`SELECT count(*) FROM criterika.${table}`)).rows[0]
      .count,
  );

it('no emite sesión si cambia la contraseña después de verificarla', async () => {
  const nextHash = await passwords.hash('Nueva-contrasena-2026');
  const racing = new PlayerLoginService({
    accounts: new PostgresLoginAccountRepository(),
    passwords: {
      hash: (value) => passwords.hash(value),
      verify: async (value, observed) => {
        const valid = await passwords.verify(value, observed);
        await asOperator([
          [
            'UPDATE criterika.cuentas SET contrasena_hash=$2 WHERE id=$1',
            [ID, nextHash],
          ],
        ]);
        return valid;
      },
    },
    profiles: new PostgresPlayerProfileRepository(),
    states: new PostgresPlayerAccountStateRepository(),
    acceptances: { pending: async () => ({ ok: true, pending: false }) },
    sessions: new RegistrationPlayerSessionsService(sessionRepo, signer),
  });
  const result = await runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) =>
      racing.login(
        tx,
        { email: 'jugador@example.invalid', password: PASSWORD },
        new Date(),
      ),
  );
  expect(result).toEqual({ kind: 'rejected', code: 'INVALID_CREDENTIALS' });
  expect(await count('sesiones')).toBe(0);
  expect(
    (
      await operator.query(
        'SELECT contrasena_hash FROM criterika.cuentas WHERE id=$1',
        [ID],
      )
    ).rows[0].contrasena_hash,
  ).toBe(nextHash);
});

it('inicia sesión: 200, token verificable y sesión persistida a 30 días', async () => {
  const key = randomUUID();
  const r = await app.login(body, key, randomUUID());
  expect(r.status).toBe(200);
  expect(r.replayed).toBe(false);
  const session = r.body as Record<string, any>;
  expect(session).toMatchObject({
    tokenType: 'Bearer',
    accessExpiresIn: 900,
    requiereNuevaAceptacion: false,
    usuario: { id: ID, correo: 'jugador@example.invalid', estado: 'ACTIVA' },
  });
  const verified = verifyPlayerAccessToken(
    session.accessToken,
    {
      publicKey: signer.publicKey,
      issuer: 'criterika-api',
      audience: 'criterika-player',
      keyId: 'player-v1',
    },
    new Date(),
  );
  expect(verified).toMatchObject({
    ok: true,
    accountId: ID,
    sessionId: session.sessionId,
  });
  const row = (
    await operator.query(
      'SELECT cuenta_id,refresh_hash,creada_en,expira_en FROM criterika.sesiones WHERE id=$1',
      [session.sessionId],
    )
  ).rows[0];
  expect(row.cuenta_id).toBe(ID);
  expect(Buffer.from(row.refresh_hash)).toEqual(
    createHash('sha256').update(session.refreshToken, 'ascii').digest(),
  );
  expect(row.expira_en.getTime() - row.creada_en.getTime()).toBe(
    30 * 24 * 3600 * 1000,
  );
});

it('usuario desconocido y contraseña incorrecta producen el mismo 401 sin sesión', async () => {
  const wrong = await app.login(
    { ...body, contrasena: 'Otra-contrasena-2026' },
    randomUUID(),
  );
  const unknown = await app.login(
    { correo: 'nadie@example.invalid', contrasena: PASSWORD },
    randomUUID(),
  );
  expect(wrong.status).toBe(401);
  expect(wrong.body).toEqual({ code: 'INVALID_CREDENTIALS' });
  expect(unknown).toEqual({ ...wrong, replayed: false });
  expect(await count('sesiones')).toBe(0);
});

it('la repetición con la misma clave devuelve la misma sesión sin crear otra', async () => {
  const key = randomUUID();
  const first = await app.login(body, key);
  const second = await app.login(body, key);
  expect(second).toEqual({ ...first, replayed: true });
  expect(await count('sesiones')).toBe(1);
});

it('la misma clave con otras credenciales se rechaza', async () => {
  const key = randomUUID();
  await app.login(body, key);
  const other = await app.login(
    { ...body, contrasena: 'Otra-contrasena-2026' },
    key,
  );
  expect(other.status).toBe(409);
  expect(other.body).toEqual({ code: 'IDEMPOTENCY_KEY_REUSED' });
  expect(await count('sesiones')).toBe(1);
});

it('el 401 también se repite con su clave aunque la contraseña ya coincida', async () => {
  const key = randomUUID();
  const bad = { ...body, contrasena: 'Otra-contrasena-2026' };
  const first = await app.login(bad, key);
  await asOperator([
    [
      'UPDATE criterika.cuentas SET contrasena_hash=$2 WHERE id=$1',
      [ID, await passwords.hash('Otra-contrasena-2026')],
    ],
  ]);
  const second = await app.login(bad, key);
  expect(first.status).toBe(401);
  expect(second).toEqual({ ...first, replayed: true });
  expect(await count('sesiones')).toBe(0);
});

it('una clave vencida se rechaza y no crea una sesión nueva', async () => {
  const key = randomUUID();
  await app.login(body, key);
  await operator.query(
    `UPDATE criterika.controles_idempotencia SET creado_en=now()-interval '30 hours', expira_en=now()-interval '10 hours'`,
  );
  const again = await app.login(body, key);
  expect(again.status).toBe(409);
  expect(again.body).toEqual({ code: 'STATE_CONFLICT' });
  expect(await count('sesiones')).toBe(1);
});

it('retirada la fila y alcanzado el horizonte de purga, la clave no crea otra sesión con la cuenta habilitada', async () => {
  const key = randomUUID();
  await app.login(body, key);
  await operator.query(
    `UPDATE criterika.controles_idempotencia SET creado_en=now()-interval '30 hours', expira_en=now()-interval '10 hours'`,
  );
  const retention = new PostgresIdempotencyRetentionRepository();
  const maintenance = new TransactionRunner(operator);
  const context = () => ({
    tipo: 'MANTENIMIENTO' as const,
    requestId: randomUUID(),
    motivo: 'Prueba',
  });
  expect(
    await maintenance.run(context(), (tx) =>
      retention.retireExpired(tx, new Date(), 10, 30 * 86_400_000),
    ),
  ).toBe(1);
  const far = new Date(Date.now() + 400 * 86_400_000);
  expect(
    await maintenance.run(context(), (tx) =>
      retention.purgeExpiredMarks(tx, far, 10),
    ),
  ).toBe(1);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(far);
  try {
    const same = await app.login(body, key);
    expect(same.status).toBe(409);
    expect(same.body).toEqual({ code: 'STATE_CONFLICT' });
    const other = await app.login(
      { ...body, contrasena: 'Otra-contrasena-2026' },
      key,
    );
    expect(other.status).toBe(409);
    expect(other.body).toEqual({ code: 'STATE_CONFLICT' });
    expect(await count('sesiones')).toBe(1);
    expect(await count('controles_idempotencia')).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('una sesión revocada no recupera la respuesta repetida', async () => {
  const key = randomUUID();
  await app.login(body, key);
  await operator.query('UPDATE criterika.sesiones SET revocada_en=now()');
  const again = await app.login(body, key);
  expect(again.status).toBe(403);
  expect(again.body).toEqual({ code: 'OPERATION_FORBIDDEN' });
  expect(await count('sesiones')).toBe(1);
});

it('claves distintas crean sesiones independientes', async () => {
  await app.login(body, randomUUID());
  await app.login(body, randomUUID());
  expect(await count('sesiones')).toBe(2);
});

it('permite sesión con cancelación en proceso y aceptación pendiente', async () => {
  pendingAcceptance = true;
  await asOperator([
    [
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [ID],
    ],
  ]);
  const r = await app.login(body, randomUUID());
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({
    requiereNuevaAceptacion: true,
    usuario: { estado: 'CANCELACION_EN_PROCESO' },
  });
});

it('entrada inválida: 422 sin consultar la base; clave ausente: 400', async () => {
  expect((await app.login({ correo: 'x' }, randomUUID())).status).toBe(422);
  expect((await app.login(body, undefined)).status).toBe(400);
  expect((await app.login(body, 'no-es-uuid')).status).toBe(400);
  expect(await count('controles_idempotencia')).toBe(0);
});

it('ante 6 intentos simultáneos con distintas claves cada uno obtiene su propia sesión', async () => {
  const results = await Promise.all(
    Array.from({ length: 6 }, () => app.login(body, randomUUID())),
  );
  expect(results.every((r) => r.status === 200)).toBe(true);
  expect(await count('sesiones')).toBe(6);
});

it('ante la misma clave concurrente solo se crea una sesión', async () => {
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => app.login(body, key)),
  );
  expect(await count('sesiones')).toBe(1);
  expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(
    1,
  );
  for (const r of results) expect([200, 409]).toContain(r.status);
});
