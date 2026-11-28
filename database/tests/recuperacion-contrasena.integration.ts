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
/** What the mail worker would send: the opaque token. */
const tokenOf = async (index = -1) => {
  const rows = await challenges();
  const row = rows.at(index)!;
  const payload = protection.recoverMail(row.id, row.mensaje_envio_cifrado!);
  if (payload.kind !== 'RECOVERY') throw new Error('tipo');
  return payload.token;
};
const reset = (token: string, newPassword = NEW, key = randomUUID()) =>
  app.reset({ token, nuevaContrasena: newPassword }, key);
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

it('solicitud conocida y desconocida devuelven el mismo acuse; solo la conocida deja un enlace', async () => {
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

it('cuenta sin correo confirmado o en cancelación no recibe enlace, con la misma respuesta', async () => {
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

it('un segundo envío en menos de un minuto no genera otro enlace', async () => {
  await requestLink();
  await requestLink();
  await Promise.all([requestLink(), requestLink(), requestLink()]);
  expect(await challenges()).toHaveLength(1);
});

it('restablece la contraseña, revoca todas las sesiones y consume el enlace', async () => {
  const a = await h.login();
  const b = await h.login();
  const other = await h.login('otra@example.invalid');
  await requestLink();
  const result = await reset(await tokenOf());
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

it('el enlace es de un solo uso aunque se envíe con otra clave de idempotencia', async () => {
  await requestLink();
  const token = await tokenOf();
  expect((await reset(token)).status).toBe(204);
  const again = await reset(token, 'Otra-contrasena-2027');
  expect(again).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });
  expect(await loginStatus(EMAIL, NEW)).toBe(200);
});

it('reintentar con la misma clave devuelve la respuesta guardada sin repetir el efecto', async () => {
  await requestLink();
  const token = await tokenOf();
  const key = randomUUID();
  expect(await reset(token, NEW, key)).toMatchObject({
    status: 204,
    replayed: false,
  });
  expect(await reset(token, NEW, key)).toMatchObject({
    status: 204,
    replayed: true,
  });
});

it.each([
  ['malformado', () => Promise.resolve('x'.repeat(65))],
  ['otro secreto', async () => (await tokenOf()).slice(0, 22) + 'A'.repeat(43)],
  [
    'desafío desconocido',
    async () => protection.issueRecovery(randomUUID()).token,
  ],
])('token %s: 401 CODE_INVALID y nada cambia', async (_n, make) => {
  const a = await h.login();
  await requestLink();
  const result = await reset(await make());
  expect(result).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
  expect((await h.session(a.sessionId)).revocada_en).toBeNull();
  expect((await challenges())[0].usado_en).toBeNull();
});

it('un enlace vencido no restablece nada', async () => {
  await requestLink();
  const token = await tokenOf();
  await h.asOperator([
    [
      `UPDATE criterika.desafios_verificacion SET creado_en=now()-interval '11 minutes',
       expira_en=now()-interval '1 minute' WHERE finalidad='RECUPERACION'`,
    ],
  ]);
  expect(await reset(token)).toMatchObject({ status: 401 });
  expect(await loginStatus(EMAIL, PASSWORD)).toBe(200);
});

it('el restablecimiento invalida los demás enlaces pendientes de la cuenta', async () => {
  await requestLink();
  const first = await tokenOf();
  await h.asOperator([
    [
      "UPDATE criterika.desafios_verificacion SET creado_en=now()-interval '2 minutes' WHERE finalidad='RECUPERACION'",
    ],
  ]);
  await requestLink();
  expect(await challenges()).toHaveLength(2);
  const second = await tokenOf();
  expect((await reset(second)).status).toBe(204);
  expect(await reset(first, 'Tercera-contrasena-2026')).toMatchObject({
    status: 401,
  });
  expect(await loginStatus(EMAIL, NEW)).toBe(200);
});

it('dos restablecimientos simultáneos con el mismo enlace: solo uno se aplica', async () => {
  await requestLink();
  const token = await tokenOf();
  const [x, y] = await Promise.all([
    reset(token, 'Primera-contrasena-2026'),
    reset(token, 'Segunda-contrasena-2026'),
  ]);
  expect([x.status, y.status].sort()).toEqual([204, 401]);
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
  expect((await reset(await tokenOf())).status).toBe(204);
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

describe('envío del correo', () => {
  const worker = (send: (m: unknown) => Promise<unknown>) =>
    new SecurityMailWorker(
      h.pool,
      new PostgresSecurityMailRepository(),
      protection,
      { send } as never,
      'https://app.example.invalid/recuperar',
    );

  it('envía una vez el enlace al correo de la cuenta y borra el mensaje sellado', async () => {
    await requestLink();
    const sent: { to: string; text: string; idempotencyKey: string }[] = [];
    const w = worker(async (m) => void sent.push(m as never));
    expect(await w.drain(20)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(await w.drain(20)).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(EMAIL);
    expect(sent[0].text).toContain(
      'https://app.example.invalid/recuperar#token=',
    );
    const [row] = await challenges();
    expect(row.estado_envio).toBe('ENVIADO');
    expect(row.mensaje_envio_cifrado).toBeNull();
  });

  it('el token enviado restablece la contraseña', async () => {
    await requestLink();
    let text = '';
    await worker(async (m) => void (text = (m as { text: string }).text)).drain(
      20,
    );
    const token = /#token=([A-Za-z0-9_-]{65})/.exec(text)![1];
    expect((await reset(token)).status).toBe(204);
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

  it('un enlace vencido o ya usado no se envía y pierde su mensaje', async () => {
    await requestLink();
    const token = await tokenOf();
    await reset(token);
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
