import { randomUUID } from 'node:crypto';
import { SecurityMailProtection } from '../../src/infrastructure/registration/security-mail-protection.js';
import { SecurityMailWorker } from '../../src/infrastructure/registration/security-mail-worker.js';
import { PostgresLoginAccountRepository } from '../../src/modules/accounts/repositories/login-account.repository.js';
import { PasswordRecoveryApplication } from '../../src/modules/auth/password-recovery-application.js';
import { PasswordRecoveryService } from '../../src/modules/auth/password-recovery.js';
import { PostgresPasswordRepository } from '../../src/modules/auth/repositories/password.repository.js';
import { PostgresSecurityMailRepository } from '../../src/modules/auth/repositories/security-mail.repository.js';
import { authHarness, PASSWORD, PLAYER_ID } from './helpers/auth-harness.js';

const h = authHarness();
const protection = new SecurityMailProtection(
  Buffer.alloc(32, 31),
  Buffer.alloc(32, 32),
);
const passwords = new PostgresPasswordRepository();
const service = new PasswordRecoveryService({
  accounts: new PostgresLoginAccountRepository(),
  recoveries: passwords,
  protection,
});
const app = new PasswordRecoveryApplication({
  recovery: service,
  passwords: h.passwords,
  idempotency: h.idempotency,
  unitOfWork: h.unitOfWork,
});
const NEW = 'Nueva-contrasena-2026';
const EMAIL = 'jugador@example.invalid';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';

const requestLink = (email = EMAIL) =>
  app.request({ correo: email }, randomUUID());
const challenges = async (purpose = 'RECUPERACION') =>
  (
    await h.operator.query(
      `SELECT id,cuenta_id,usado_en,estado_envio,mensaje_envio_cifrado,creado_en,expira_en
       FROM criterika.desafios_verificacion WHERE finalidad=$1 ORDER BY creado_en`,
      [purpose],
    )
  ).rows as {
    id: string;
    cuenta_id: string;
    usado_en: Date | null;
    estado_envio: string;
    mensaje_envio_cifrado: Buffer | null;
    creado_en: Date;
    expira_en: Date;
  }[];
/** What the mail worker would send: the six-digit code of the latest challenge. */
const codeOf = async (index = -1) => {
  const rows = await challenges();
  const row = rows.at(index)!;
  const payload = protection.recoverMail(row.id, row.mensaje_envio_cifrado!);
  if (payload.kind !== 'RECOVERY_CODE') throw new Error('tipo');
  return payload.code;
};
const wrongCode = (code: string) => (code === '000000' ? '000001' : '000000');
const reset = (
  code: string,
  newPassword = NEW,
  key = randomUUID(),
  email = EMAIL,
) =>
  app.reset({ correo: email, codigo: code, nuevaContrasena: newPassword }, key);
const ageChallenges = (interval: string) =>
  h.asOperator([
    [
      `UPDATE criterika.desafios_verificacion SET creado_en=creado_en-$1::interval,
       expira_en=expira_en-$1::interval,reenvio_disponible_en=reenvio_disponible_en-$1::interval
       WHERE finalidad='RECUPERACION'`,
      [interval],
    ],
  ]);
const failures = async () =>
  (
    await h.operator.query(
      `SELECT intentos_fallidos,usado_en FROM criterika.desafios_verificacion
       WHERE finalidad='RECUPERACION' ORDER BY creado_en DESC LIMIT 1`,
    )
  ).rows[0] as { intentos_fallidos: number; usado_en: Date | null };
const loginStatus = async (email: string, password: string) =>
  (
    await h.loginApp.login(
      { correo: email, contrasena: password },
      randomUUID(),
    )
  ).status;

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

it('solicitud conocida y desconocida devuelven el mismo acuse; solo la conocida deja un desafío', async () => {
  const known = await requestLink();
  const unknown = await requestLink('nadie@example.invalid');
  expect(known.status).toBe(202);
  expect(unknown).toEqual(known);
  const rows = await challenges();
  expect(rows).toHaveLength(1);
  expect(rows[0].cuenta_id).toBe(PLAYER_ID);
  expect(rows[0].estado_envio).toBe('PENDIENTE');
  expect(rows[0].expira_en.getTime() - rows[0].creado_en.getTime()).toBe(
    600_000,
  );
});

it('cuenta sin correo confirmado o en cancelación no recibe código, con la misma respuesta', async () => {
  await h.asOperator([
    [
      'UPDATE criterika.cuentas SET correo_confirmado_en=NULL WHERE id=$1',
      [PLAYER_ID],
    ],
  ]);
  expect((await requestLink()).status).toBe(202);
  expect(await challenges()).toHaveLength(0);
  await h.asOperator([
    [
      "UPDATE criterika.cuentas SET correo_confirmado_en=now(),situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [PLAYER_ID],
    ],
  ]);
  expect((await requestLink()).status).toBe(202);
  expect(await challenges()).toHaveLength(0);
});

it('un segundo envío en menos de un minuto no genera otro código', async () => {
  await requestLink();
  await requestLink();
  await Promise.all([requestLink(), requestLink(), requestLink()]);
  expect(await challenges()).toHaveLength(1);
});

it('el código es de seis dígitos y se conserva con ceros a la izquierda', async () => {
  await requestLink();
  const code = await codeOf();
  expect(code).toMatch(/^[0-9]{6}$/);
  const [row] = await challenges();
  const clase = await h.operator.query(
    'SELECT clase,reenvio_disponible_en FROM criterika.desafios_verificacion WHERE id=$1',
    [row.id],
  );
  expect(clase.rows[0].clase).toBe('CODIGO');
  expect(
    clase.rows[0].reenvio_disponible_en.getTime() - row.creado_en.getTime(),
  ).toBe(60_000);
});

it('un código con ceros a la izquierda restablece la contraseña', async () => {
  await requestLink();
  const [row] = await challenges();
  const verifier = protection.recoveryCodeVerifier(row.id, PLAYER_ID, '000042');
  await h.asOperator([
    [
      'UPDATE criterika.desafios_verificacion SET verificador_hash=$2 WHERE id=$1',
      [row.id, verifier],
    ],
  ]);
  expect((await reset('42')).status).toBe(422);
  expect((await reset('000042')).status).toBe(204);
  expect(await loginStatus(EMAIL, NEW)).toBe(200);
});

it('restablece la contraseña, revoca todas las sesiones y consume el código', async () => {
  const a = await h.login();
  const b = await h.login();
  const other = await h.login('otra@example.invalid');
  await requestLink();
  const result = await reset(await codeOf());
  expect(result).toMatchObject({ status: 204, replayed: false });
  expect((await h.session(a.sessionId)).revocada_en).not.toBeNull();
  expect((await h.session(b.sessionId)).revocada_en).not.toBeNull();
  expect((await h.session(other.sessionId)).revocada_en).toBeNull();
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(401);
  expect(await loginStatus(EMAIL, NEW)).toBe(200);
  const [row] = await challenges();
  expect(row.usado_en).not.toBeNull();
  expect(row.mensaje_envio_cifrado).toBeNull();
});

it('el código es de un solo uso aunque se envíe con otra clave de idempotencia', async () => {
  await requestLink();
  const code = await codeOf();
  expect((await reset(code)).status).toBe(204);
  const again = await reset(code, 'Otra-contrasena-2027');
  expect(again).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });
  expect(await loginStatus(EMAIL, NEW)).toBe(200);
});

it('reintentar con la misma clave devuelve la respuesta guardada sin repetir el efecto', async () => {
  await requestLink();
  const code = await codeOf();
  const key = randomUUID();
  expect(await reset(code, NEW, key)).toMatchObject({
    status: 204,
    replayed: false,
  });
  expect(await reset(code, NEW, key)).toMatchObject({
    status: 204,
    replayed: true,
  });
  expect(await reset(code, 'Distinta-contrasena-2027', key)).toMatchObject({
    status: 409,
    body: { code: 'IDEMPOTENCY_KEY_REUSED' },
  });
  expect(await loginStatus(EMAIL, NEW)).toBe(200);
});

it('un código incorrecto da 401 genérico, cuenta un fallo y no cambia nada', async () => {
  const a = await h.login();
  await requestLink();
  const wrong = wrongCode(await codeOf());
  const result = await reset(wrong);
  expect(result).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
  expect((await h.session(a.sessionId)).revocada_en).toBeNull();
  expect(await failures()).toMatchObject({
    intentos_fallidos: 1,
    usado_en: null,
  });
});

it('el quinto fallo agota el desafío y el código correcto ya no sirve', async () => {
  await requestLink();
  const good = await codeOf();
  const wrong = wrongCode(good);
  for (let i = 1; i <= 5; i++) {
    expect((await reset(wrong)).status).toBe(401);
    expect((await failures()).intentos_fallidos).toBe(i);
  }
  const state = await failures();
  expect(state.usado_en).not.toBeNull();
  expect((await challenges())[0].mensaje_envio_cifrado).toBeNull();
  expect(await reset(good)).toMatchObject({ status: 401 });
  expect((await failures()).intentos_fallidos).toBe(5);
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
});

it('un código correcto de otro correo o de otra cuenta no sirve', async () => {
  await requestLink();
  const code = await codeOf();
  expect(
    (await reset(code, NEW, randomUUID(), 'otra@example.invalid')).status,
  ).toBe(401);
  expect(
    (await reset(code, NEW, randomUUID(), 'nadie@example.invalid')).status,
  ).toBe(401);
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
  expect((await reset(code)).status).toBe(204);
});

it('el código de un desafío no valida otro: ligado a desafío y cuenta', async () => {
  await requestLink();
  const [row] = await challenges();
  const forged = protection.recoveryCodeVerifier(row.id, ADMIN_ID, '123456');
  await h.asOperator([
    [
      'UPDATE criterika.desafios_verificacion SET verificador_hash=$2 WHERE id=$1',
      [row.id, forged],
    ],
  ]);
  expect((await reset('123456')).status).toBe(401);
});

it('un código vencido no restablece nada', async () => {
  await requestLink();
  const code = await codeOf();
  await ageChallenges('11 minutes');
  expect(await reset(code)).toMatchObject({ status: 401 });
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
});

it('un reenvío antes de 60 s no reemplaza el código; después de 60 s sí e invalida el anterior', async () => {
  await requestLink();
  const first = await codeOf();
  await requestLink();
  expect(await challenges()).toHaveLength(1);
  await ageChallenges('61 seconds');
  await requestLink();
  const rows = await challenges();
  expect(rows).toHaveLength(2);
  expect(rows[0].usado_en).not.toBeNull();
  expect(rows[0].mensaje_envio_cifrado).toBeNull();
  const second = await codeOf();
  if (second !== first) expect((await reset(first)).status).toBe(401);
  expect((await reset(second)).status).toBe(204);
});

it('rotar desafíos no da intentos ilimitados: tope de emisiones por hora y fallos por desafío', async () => {
  for (let i = 0; i < 5; i++) {
    await requestLink();
    await ageChallenges('61 seconds');
  }
  expect(await challenges()).toHaveLength(5);
  await requestLink();
  expect(await challenges()).toHaveLength(5);
  await ageChallenges('1 hour');
  await requestLink();
  expect(await challenges()).toHaveLength(6);
});

it('el restablecimiento invalida los demás desafíos pendientes de la cuenta', async () => {
  await requestLink();
  await ageChallenges('2 minutes');
  await requestLink();
  const rows = await challenges();
  expect(rows).toHaveLength(2);
  expect(rows[0].usado_en).not.toBeNull();
  expect((await reset(await codeOf())).status).toBe(204);
  expect((await challenges()).every((r) => r.usado_en !== null)).toBe(true);
});

it('dos confirmaciones simultáneas con el mismo código: solo una se aplica', async () => {
  await requestLink();
  const code = await codeOf();
  const [x, y] = await Promise.all([
    reset(code, 'Primera-contrasena-2026'),
    reset(code, 'Segunda-contrasena-2026'),
  ]);
  expect([x.status, y.status].sort()).toEqual([204, 401]);
});

it('fallos simultáneos no pierden incrementos y nunca pasan de cinco', async () => {
  await requestLink();
  const wrong = wrongCode(await codeOf());
  const results = await Promise.all(
    Array.from({ length: 8 }, () => reset(wrong)),
  );
  expect(results.every((r) => r.status === 401)).toBe(true);
  expect(await failures()).toMatchObject({ intentos_fallidos: 5 });
});

it('una confirmación local inválida (contraseña débil) no consume ni cuenta fallos', async () => {
  await requestLink();
  const code = await codeOf();
  expect((await reset(code, 'corta')).status).toBe(422);
  expect((await reset(wrongCode(code), 'corta')).status).toBe(422);
  expect(await failures()).toMatchObject({
    intentos_fallidos: 0,
    usado_en: null,
  });
  expect((await reset(code)).status).toBe(204);
});

it('cuenta inexistente, deshabilitada o sin confirmar responde igual que un código incorrecto', async () => {
  const unknown = await reset(
    '123456',
    NEW,
    randomUUID(),
    'nadie@example.invalid',
  );
  await requestLink();
  const wrong = await reset(wrongCode(await codeOf()));
  expect(unknown).toMatchObject({ status: wrong.status, body: wrong.body });
  await h.asOperator([
    [
      'UPDATE criterika.cuentas SET correo_confirmado_en=NULL WHERE id=$1',
      [PLAYER_ID],
    ],
  ]);
  expect((await reset(await codeOf())).status).toBe(401);
});

it('un enlace o token anterior ya no se acepta: el cuerpo legado se rechaza con 422', async () => {
  const legacy = await app.reset(
    { token: 'a'.repeat(65), nuevaContrasena: NEW },
    randomUUID(),
  );
  expect(legacy.status).toBe(422);
});

it('un administrador también puede recuperar su contraseña y pierde sesiones y códigos pendientes', async () => {
  await h.asOperator([
    [
      `UPDATE criterika.cuentas SET correo_normalizado='admin1@example.invalid',
       correo_presentacion='admin1@example.invalid',correo_confirmado_en=now() WHERE id=$1`,
      [ADMIN_ID],
    ],
    [
      `INSERT INTO criterika.desafios_verificacion(id,cuenta_id,clase,finalidad,correo_destino,verificador_hash,mensaje_envio_cifrado,creado_en,expira_en,reenvio_disponible_en)
       VALUES (gen_random_uuid(),$1,'CODIGO','LOGIN_ADMIN','admin1@example.invalid',decode(repeat('ab',32),'hex'),decode('01','hex'),now(),now()+interval '10 minutes',now()+interval '1 minute')`,
      [ADMIN_ID],
    ],
  ]);
  await requestLink('admin1@example.invalid');
  expect(
    (await reset(await codeOf(), NEW, randomUUID(), 'admin1@example.invalid'))
      .status,
  ).toBe(204);
  const pending = await h.operator.query(
    `SELECT usado_en,mensaje_envio_cifrado FROM criterika.desafios_verificacion WHERE finalidad='LOGIN_ADMIN'`,
  );
  expect(pending.rows[0].usado_en).not.toBeNull();
  expect(pending.rows[0].mensaje_envio_cifrado).toBeNull();
  const role = await h.operator.query(
    'SELECT rol FROM criterika.cuentas WHERE id=$1',
    [ADMIN_ID],
  );
  expect(role.rows[0].rol).toBe('ADMINISTRADOR');
});

describe('envío del correo (proveedor simulado, sin envíos reales)', () => {
  const worker = (send: (m: unknown) => Promise<unknown>) =>
    new SecurityMailWorker(
      h.pool,
      new PostgresSecurityMailRepository(),
      protection,
      { send } as never,
    );

  it('envía una vez el código legible al correo de la cuenta y borra el mensaje sellado', async () => {
    await requestLink();
    const sent: { to: string; text: string; idempotencyKey: string }[] = [];
    const w = worker(async (m) => void sent.push(m as never));
    expect(await w.drain(20)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(await w.drain(20)).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(EMAIL);
    expect(sent[0].text).toMatch(/\b[0-9]{6}\b/);
    expect(sent[0].text).not.toContain('http');
    const [row] = await challenges();
    expect(row.estado_envio).toBe('ENVIADO');
    expect(row.mensaje_envio_cifrado).toBeNull();
  });

  it('el código enviado restablece la contraseña', async () => {
    await requestLink();
    let text = '';
    await worker(async (m) => void (text = (m as { text: string }).text)).drain(
      20,
    );
    const code = /\b([0-9]{6})\b/.exec(text)![1];
    expect((await reset(code)).status).toBe(204);
  });

  it('un fallo de SMTP se reintenta en el siguiente ciclo', async () => {
    await requestLink();
    expect(
      await worker(async () => {
        throw new Error('smtp');
      }).drain(20),
    ).toEqual({ sent: 0, failed: 1, skipped: 0 });
    expect((await challenges())[0].estado_envio).toBe('ERROR');
    const ok = vi.fn(async () => undefined);
    expect(await worker(ok).drain(20)).toEqual({
      sent: 1,
      failed: 0,
      skipped: 0,
    });
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('un desafío vencido, usado o reemplazado no se envía y pierde su mensaje', async () => {
    await requestLink();
    await reset(await codeOf());
    const send = vi.fn(async () => undefined);
    expect(await worker(send).drain(20)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 0,
    });
    expect(send).not.toHaveBeenCalled();

    await h.asOperator([
      [
        "UPDATE criterika.desafios_verificacion SET usado_en=NULL,estado_envio='PENDIENTE',mensaje_envio_cifrado=decode('01','hex'),creado_en=now()-interval '11 minutes',expira_en=now()-interval '1 minute' WHERE finalidad='RECUPERACION'",
      ],
    ]);
    expect(await worker(send).drain(20)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 1,
    });
    expect(send).not.toHaveBeenCalled();
    expect((await challenges())[0].mensaje_envio_cifrado).toBeNull();
  });
});

describe('reloj vivo ante esperas reales de PostgreSQL', () => {
  let now = new Date();
  /** Same service and repositories, with the unit of work driven by the test clock. */
  const timedApp = new PasswordRecoveryApplication({
    recovery: service,
    passwords: h.passwords,
    idempotency: h.idempotency,
    unitOfWork: {
      execute: (i: never, f: never, w: never, _c: unknown, r: never) =>
        h.unitOfWork.execute(i, f, w, () => now, r),
    } as never,
  });
  const timedRequest = () => timedApp.request({ correo: EMAIL }, randomUUID());
  const timedReset = (code: string) =>
    timedApp.reset(
      { correo: EMAIL, codigo: code, nuevaContrasena: NEW },
      randomUUID(),
    );
  /** Holds a row lock in another transaction until `release` is called. */
  const holdLock = async (sql: string, params: unknown[]) => {
    const client = await h.operator.connect();
    await client.query('BEGIN');
    await client.query(sql, params);
    return async () => {
      await client.query('COMMIT');
      client.release();
    };
  };
  /** Waits for a real lock wait, observed through pg_blocking_pids, not for a fixed pause. */
  const waitUntilBlocked = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { rows } = await h.operator.query<{ blocked: string }>(
        `SELECT count(*)::text AS blocked FROM pg_stat_activity
         WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`,
      );
      if (Number(rows[0].blocked) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('La operación nunca quedó esperando un bloqueo.');
  };
  const lockAccount = () =>
    holdLock('SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE', [
      PLAYER_ID,
    ]);
  const lockChallenge = () =>
    holdLock(
      "SELECT id FROM criterika.desafios_verificacion WHERE finalidad='RECUPERACION' FOR UPDATE",
      [],
    );
  /** Issues a code at the current real time and returns its persisted expiry. */
  const issued = async () => {
    now = new Date();
    expect((await timedRequest()).status).toBe(202);
    const row = (await challenges())[0];
    return { code: await codeOf(), expires: row.expira_en };
  };
  const untouched = async () => {
    expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
    expect(await loginStatus(EMAIL, NEW)).toBe(401);
    expect(await failures()).toMatchObject({
      intentos_fallidos: 0,
      usado_en: null,
    });
  };

  it('un código que vence mientras se espera el bloqueo de la cuenta se rechaza sin cambiar nada', async () => {
    const { code, expires } = await issued();
    now = new Date(expires.getTime() - 1000);
    const release = await lockAccount();
    try {
      const pending = timedReset(code);
      await waitUntilBlocked();
      now = new Date(expires.getTime() + 1000);
      await release();
      expect(await pending).toMatchObject({ status: 401 });
    } finally {
      await release().catch(() => undefined);
    }
    await untouched();
  });

  it('control positivo: con la misma espera y el reloj aún vigente el código se acepta', async () => {
    const { code, expires } = await issued();
    now = new Date(expires.getTime() - 5000);
    const release = await lockAccount();
    const pending = timedReset(code);
    await waitUntilBlocked();
    now = new Date(expires.getTime() - 1000);
    await release();
    expect(await pending).toMatchObject({ status: 204 });
    expect(await loginStatus(EMAIL, NEW)).toBe(200);
  });

  it('un código que vence mientras se espera el bloqueo del desafío se rechaza', async () => {
    const { code, expires } = await issued();
    now = new Date(expires.getTime() - 1000);
    const release = await lockChallenge();
    try {
      const pending = timedReset(code);
      await waitUntilBlocked();
      now = new Date(expires.getTime() + 1000);
      await release();
      expect(await pending).toMatchObject({ status: 401 });
    } finally {
      await release().catch(() => undefined);
    }
    await untouched();
  });

  it.each([
    ['en el instante exacto de expiración', 0, 401],
    ['un milisegundo antes', -1, 204],
  ])('tras esperar el desafío, %s', async (_name, offset, status) => {
    const { code, expires } = await issued();
    now = new Date(expires.getTime() - 1000);
    const release = await lockChallenge();
    const pending = timedReset(code);
    await waitUntilBlocked();
    now = new Date(expires.getTime() + offset);
    await release();
    expect(await pending).toMatchObject({ status });
  });

  it('la emisión tras una espera usa el instante fresco y el correo lleva el vencimiento persistido', async () => {
    now = new Date();
    const before = now;
    const release = await lockAccount();
    const pending = timedRequest();
    await waitUntilBlocked();
    now = new Date(before.getTime() + 5 * 60_000);
    await release();
    expect((await pending).status).toBe(202);
    const [row] = await challenges();
    const created = row.creado_en.getTime();
    expect(created).toBe(now.getTime());
    expect(row.expira_en.getTime()).toBe(created + 600_000);
    const payload = protection.recoverMail(row.id, row.mensaje_envio_cifrado!);
    if (payload.kind !== 'RECOVERY_CODE') throw new Error('tipo');
    expect(payload.expiresAt.getTime()).toBe(row.expira_en.getTime());
    const next = await h.operator.query(
      'SELECT reenvio_disponible_en FROM criterika.desafios_verificacion WHERE id=$1',
      [row.id],
    );
    expect(next.rows[0].reenvio_disponible_en.getTime()).toBe(created + 60_000);
  });

  it('el límite de reenvío se mide con el instante posterior a la espera', async () => {
    now = new Date();
    await timedRequest();
    const first = now;
    const release = await lockAccount();
    const pending = timedRequest();
    await waitUntilBlocked();
    now = new Date(first.getTime() + 61_000);
    await release();
    await pending;
    expect(await challenges()).toHaveLength(2);
  });
});
