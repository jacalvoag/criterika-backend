import { randomUUID } from 'node:crypto';
import { SecurityMailProtection } from '../../src/infrastructure/registration/security-mail-protection.js';
import { SecurityMailWorker } from '../../src/infrastructure/registration/security-mail-worker.js';
import { PostgresAdminIdentityRepository } from '../../src/modules/accounts/repositories/admin-identity.repository.js';
import { PostgresLoginAccountRepository } from '../../src/modules/accounts/repositories/login-account.repository.js';
import { AdminLoginApplication } from '../../src/modules/auth/admin-login-application.js';
import { AdminLoginService } from '../../src/modules/auth/admin-login.js';
import { PostgresAdminChallengeRepository } from '../../src/modules/auth/repositories/admin-challenge.repository.js';
import { PostgresSecurityMailRepository } from '../../src/modules/auth/repositories/security-mail.repository.js';
import { verifyAccessToken } from '../../src/modules/security/player-access-token.js';
import { AdminSessionsService } from '../../src/modules/security/admin-sessions.service.js';
import { authHarness, PASSWORD } from './helpers/auth-harness.js';

const h = authHarness();
const protection = new SecurityMailProtection(
  Buffer.alloc(32, 41),
  Buffer.alloc(32, 42),
);
const adminSessions = new AdminSessionsService(h.sessionRepo, h.signer);
const app = new AdminLoginApplication({
  login: new AdminLoginService({
    runner: h.runner,
    accounts: new PostgresLoginAccountRepository(),
    identities: new PostgresAdminIdentityRepository(),
    challenges: new PostgresAdminChallengeRepository(),
    passwords: h.passwords,
    protection,
    sessions: adminSessions,
  }),
  idempotency: h.idempotency,
  unitOfWork: h.unitOfWork,
});
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const EMAIL = 'admin1@example.invalid';
const adminKey = () => ({
  publicKey: h.signer.publicKey,
  issuer: 'criterika-api',
  audience: 'criterika-admin',
  keyId: 'player-v1',
});

type Challenge = {
  id: string;
  vigenciaSegundos: number;
  maximoIntentos: number;
};
const challenge = async (password = PASSWORD, email = EMAIL) =>
  app.createChallenge({ correo: email, contrasena: password }, randomUUID());
const challengeRows = async () =>
  (
    await h.operator.query(
      `SELECT id,usado_en,intentos_fallidos,estado_envio,mensaje_envio_cifrado,reenvio_disponible_en
       FROM criterika.desafios_verificacion WHERE finalidad='LOGIN_ADMIN' ORDER BY creado_en`,
    )
  ).rows as {
    id: string;
    usado_en: Date | null;
    intentos_fallidos: number;
    estado_envio: string;
    mensaje_envio_cifrado: Buffer | null;
    reenvio_disponible_en: Date;
  }[];
/** What the mail worker would send: the code. */
const codeOf = async (id: string) => {
  const row = (await challengeRows()).find((r) => r.id === id)!;
  const payload = protection.recoverMail(id, row.mensaje_envio_cifrado!);
  if (payload.kind !== 'ADMIN_CODE') throw new Error('tipo');
  return payload.code;
};
const open = async () => {
  const r = await challenge();
  expect(r.status).toBe(202);
  const view = r.body as unknown as Challenge;
  return { id: view.id, code: await codeOf(view.id) };
};
const verify = (id: string, codigo: string, key = randomUUID()) =>
  app.verify(id, { codigo }, key);
const sessionRow = async (id: string) =>
  (
    await h.operator.query(
      'SELECT creada_en,expira_en,revocada_en FROM criterika.sesiones WHERE id=$1',
      [id],
    )
  ).rows[0] as { creada_en: Date; expira_en: Date; revocada_en: Date | null };

beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
  await h.asOperator([
    [
      `UPDATE criterika.cuentas SET contrasena_hash=$2,correo_confirmado_en=now(),nombre='Admin Uno' WHERE id=$1`,
      [ADMIN_ID, await h.passwords.hash(PASSWORD)],
    ],
  ]);
});
afterAll(() => h.close());

it('credenciales correctas crean un desafío de diez minutos con cinco intentos', async () => {
  const r = await challenge();
  expect(r.status).toBe(202);
  expect(r.body).toMatchObject({ vigenciaSegundos: 600, maximoIntentos: 5 });
  const [row] = await challengeRows();
  expect(row.estado_envio).toBe('PENDIENTE');
  expect(row.mensaje_envio_cifrado).not.toBeNull();
});

it.each([
  ['contraseña incorrecta', () => challenge('Otra-contrasena-2026')],
  ['correo desconocido', () => challenge(PASSWORD, 'nadie@example.invalid')],
  ['cuenta de jugador', () => challenge(PASSWORD, 'jugador@example.invalid')],
])('%s: 401 genérico y ningún desafío', async (_n, attempt) => {
  const r = await attempt();
  expect(r).toMatchObject({
    status: 401,
    body: { code: 'INVALID_CREDENTIALS' },
  });
  expect(await challengeRows()).toHaveLength(0);
});

it('un administrador sin correo confirmado no recibe desafío', async () => {
  await h.asOperator([
    [
      'UPDATE criterika.cuentas SET correo_confirmado_en=NULL WHERE id=$1',
      [ADMIN_ID],
    ],
  ]);
  expect((await challenge()).status).toBe(401);
  expect(await challengeRows()).toHaveLength(0);
});

it('un jugador no puede convertirse en administrador por esta vía', async () => {
  await h
    .asOperator([
      [
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,correo_confirmado_en)
       VALUES (gen_random_uuid(),'ADMINISTRADOR','cuarto@example.invalid','cuarto@example.invalid',$1,'Cuarto',now())`,
        [await h.passwords.hash(PASSWORD)],
      ],
    ])
    .catch(() => undefined);
  // The schema or the repository must keep exactly three administrators enabled.
  const admins = await h.operator.query(
    "SELECT count(*)::int AS n FROM criterika.cuentas WHERE rol='ADMINISTRADOR'",
  );
  if (admins.rows[0].n !== 3) expect((await challenge()).status).toBe(401);
});

it('el código correcto abre una sesión absoluta de ocho horas y consume el desafío', async () => {
  const { id, code } = await open();
  const r = await verify(id, code);
  expect(r.status).toBe(200);
  const body = r.body as unknown as Record<string, unknown> & {
    sessionId: string;
  };
  expect(body).toMatchObject({
    tokenType: 'Bearer',
    accessExpiresIn: 900,
    administrador: { id: ADMIN_ID, nombre: 'Admin Uno', rol: 'ADMINISTRADOR' },
  });
  expect(typeof body.refreshToken).toBe('string');
  const row = await sessionRow(body.sessionId);
  expect(row.expira_en.getTime() - row.creada_en.getTime()).toBe(8 * 3600_000);
  const [used] = await challengeRows();
  expect(used.usado_en).not.toBeNull();
  expect(used.mensaje_envio_cifrado).toBeNull();
});

it('el access token es de administrador: abre con su audiencia y no con la de jugador', async () => {
  const { id, code } = await open();
  const body = (await verify(id, code)).body as unknown as {
    accessToken: string;
    sessionId: string;
  };
  expect(
    verifyAccessToken(
      body.accessToken,
      adminKey(),
      new Date(),
      'ADMINISTRADOR',
    ),
  ).toMatchObject({
    ok: true,
    accountId: ADMIN_ID,
    sessionId: body.sessionId,
  });
  expect((await h.verifier.verify(`Bearer ${body.accessToken}`)).ok).toBe(
    false,
  );
  const found = await h.runner.read((tx) =>
    h.access.findActive(
      tx,
      ADMIN_ID,
      body.sessionId,
      'ADMINISTRADOR',
      new Date(),
    ),
  );
  expect(found?.rol).toBe('ADMINISTRADOR');
});

it('el código solo sirve una vez', async () => {
  const { id, code } = await open();
  expect((await verify(id, code)).status).toBe(200);
  expect(await verify(id, code)).toMatchObject({
    status: 401,
    body: { code: 'CODE_INVALID' },
  });
});

it('un código incorrecto cuenta y a los cinco fallos el desafío queda inservible', async () => {
  const { id, code } = await open();
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++)
    expect(await verify(id, wrong)).toMatchObject({
      status: 401,
      body: { code: 'CODE_INVALID' },
    });
  expect((await challengeRows())[0].intentos_fallidos).toBe(5);
  expect(await verify(id, code)).toMatchObject({ status: 401 });
  const sessions = await h.operator.query(
    'SELECT count(*)::int AS n FROM criterika.sesiones',
  );
  expect(sessions.rows[0].n).toBe(0);
});

it('un desafío desconocido o vencido no abre sesión', async () => {
  expect(await verify(randomUUID(), '123456')).toMatchObject({ status: 401 });
  const { id, code } = await open();
  await h.asOperator([
    [
      "UPDATE criterika.desafios_verificacion SET creado_en=now()-interval '11 minutes',expira_en=now()-interval '1 minute' WHERE id=$1",
      [id],
    ],
  ]);
  expect(await verify(id, code)).toMatchObject({ status: 401 });
});

it('dos verificaciones simultáneas con el mismo código: una sola sesión', async () => {
  const { id, code } = await open();
  const [a, b] = await Promise.all([verify(id, code), verify(id, code)]);
  expect([a.status, b.status].sort()).toEqual([200, 401]);
  const sessions = await h.operator.query(
    'SELECT count(*)::int AS n FROM criterika.sesiones',
  );
  expect(sessions.rows[0].n).toBe(1);
});

it('repetir la misma clave devuelve la misma sesión mientras esté activa y se niega al revocarla', async () => {
  const { id, code } = await open();
  const key = randomUUID();
  const first = await verify(id, code, key);
  const again = await verify(id, code, key);
  expect(again).toMatchObject({ status: 200, replayed: true });
  expect((again.body as { sessionId: string }).sessionId).toBe(
    (first.body as { sessionId: string }).sessionId,
  );
  const sessions = await h.operator.query(
    'SELECT count(*)::int AS n FROM criterika.sesiones',
  );
  expect(sessions.rows[0].n).toBe(1);
  await h.asOperator([
    [
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [(first.body as { sessionId: string }).sessionId],
    ],
  ]);
  expect(await verify(id, code, key)).toMatchObject({
    status: 403,
    body: { code: 'OPERATION_FORBIDDEN' },
  });
});

describe('reenvío', () => {
  it('antes de un minuto es conflicto; después invalida el código anterior', async () => {
    const { id, code } = await open();
    expect(await app.resend(id, randomUUID())).toMatchObject({
      status: 409,
      body: { code: 'STATE_CONFLICT' },
    });
    await h.asOperator([
      [
        "UPDATE criterika.desafios_verificacion SET reenvio_disponible_en=now()-interval '1 second' WHERE id=$1",
        [id],
      ],
    ]);
    const r = await app.resend(id, randomUUID());
    expect(r).toMatchObject({
      status: 202,
      body: { id, vigenciaSegundos: 600 },
    });
    const fresh = await codeOf(id);
    const stale = code === fresh ? null : code;
    if (stale) expect(await verify(id, stale)).toMatchObject({ status: 401 });
    expect((await verify(id, fresh)).status).toBe(200);
  });
  it('un desafío desconocido es 404 y uno usado es conflicto', async () => {
    expect(await app.resend(randomUUID(), randomUUID())).toMatchObject({
      status: 404,
    });
    const { id, code } = await open();
    await verify(id, code);
    await h.asOperator([
      [
        "UPDATE criterika.desafios_verificacion SET reenvio_disponible_en=now()-interval '1 second' WHERE id=$1",
        [id],
      ],
    ]);
    expect(await app.resend(id, randomUUID())).toMatchObject({ status: 409 });
  });
});

it('un desafío nuevo invalida el anterior de la misma cuenta', async () => {
  const first = await open();
  const second = await open();
  expect(await verify(first.id, first.code)).toMatchObject({ status: 401 });
  expect((await verify(second.id, second.code)).status).toBe(200);
});

it('si la contraseña cambia entre la verificación y la creación, no se emite desafío', async () => {
  const slow = {
    hash: (p: string) => h.passwords.hash(p),
    verify: async (password: string, encoded: string) => {
      const ok = await h.passwords.verify(password, encoded);
      await h.asOperator([
        [
          'UPDATE criterika.cuentas SET contrasena_hash=$2 WHERE id=$1',
          [ADMIN_ID, await h.passwords.hash('Concurrente-2026-clave')],
        ],
      ]);
      return ok;
    },
  };
  const racing = new AdminLoginApplication({
    login: new AdminLoginService({
      runner: h.runner,
      accounts: new PostgresLoginAccountRepository(),
      identities: new PostgresAdminIdentityRepository(),
      challenges: new PostgresAdminChallengeRepository(),
      passwords: slow,
      protection,
      sessions: adminSessions,
    }),
    idempotency: h.idempotency,
    unitOfWork: h.unitOfWork,
  });
  const r = await racing.createChallenge(
    { correo: EMAIL, contrasena: PASSWORD },
    randomUUID(),
  );
  expect(r).toMatchObject({
    status: 401,
    body: { code: 'INVALID_CREDENTIALS' },
  });
  expect(await challengeRows()).toHaveLength(0);
});

describe('envío del código', () => {
  it('el trabajador envía el código al correo del administrador una vez', async () => {
    const { id, code } = await open();
    const sent: { to: string; text: string; subject: string }[] = [];
    const worker = new SecurityMailWorker(
      h.pool,
      new PostgresSecurityMailRepository(),
      protection,
      { send: async (m: unknown) => void sent.push(m as never) } as never,
      '',
    );
    expect(await worker.drain(20)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(await worker.drain(20)).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(sent[0].to).toBe(EMAIL);
    expect(sent[0].text).toContain(code);
    expect((await challengeRows()).find((r) => r.id === id)!.estado_envio).toBe(
      'ENVIADO',
    );
  });
});
