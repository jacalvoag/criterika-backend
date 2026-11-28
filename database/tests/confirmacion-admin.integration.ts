import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AdminProvisioner } from '../../src/operations/admin/provision-admin.js';
import {
  AdminEmailVerifier,
  type AdminEmailDelivery,
} from '../../src/operations/admin/verify-admin-email.js';
import { BootstrapEmailCode } from '../../src/operations/admin/bootstrap-email-code.js';
import { BootstrapAdminEmailRepository } from '../../src/operations/admin/admin-email.repository.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';

function local(name: string) {
  const u = new URL(process.env[name] ?? 'invalid:');
  if (
    !['postgres:', 'postgresql:'].includes(u.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(u.pathname)
  )
    throw new Error('Solo PostgreSQL local desechable de pruebas.');
  return u;
}
const appUrl = local('PERSISTENCE_TEST_URL'),
  operatorUrl = local('PERSISTENCE_TEST_ADMIN_URL');
if (
  appUrl.host !== operatorUrl.host ||
  appUrl.pathname !== operatorUrl.pathname ||
  appUrl.username === operatorUrl.username
)
  throw new Error('Separar aplicación y operador en la misma base desechable.');
const app = new Pool({
  connectionString: appUrl.toString(),
  max: 2,
  statement_timeout: 6000,
});
const operator = new Pool({
  connectionString: operatorUrl.toString(),
  options: '-c role=criterika_owner',
  max: 3,
  statement_timeout: 6000,
});
const runner = new TransactionRunner(operator);
const context = () => ({
  tipo: 'MANTENIMIENTO' as const,
  requestId: randomUUID(),
  motivo: 'Prueba ficticia de confirmación administrativa.',
});
const roster = {
  administradores: ['uno', 'dos', 'tres'].map((n) => ({
    correo: n + '@example.invalid',
    nombre: n,
    apellidos: 'Prueba',
  })),
};
const password = 'Contraseña ficticia de correo 58294';
const email = 'uno@example.invalid';
let id: string, now: number;
let delivery: { send: ReturnType<typeof vi.fn<AdminEmailDelivery['send']>> };
const make = (pool = operator) =>
  new AdminEmailVerifier(
    pool,
    delivery,
    undefined,
    () =>
      new BootstrapEmailCode(
        () => now,
        () => '123456',
      ),
  );
const verify = (read = async () => '123456') =>
  make().verify(roster, email, password, read);
const state = async () =>
  (
    await operator.query(
      'SELECT correo_confirmado_en,version FROM criterika.cuentas WHERE id=$1',
      [id],
    )
  ).rows[0];

beforeEach(async () => {
  await operator.query(
    'TRUNCATE criterika.cuentas,criterika.eventos_auditoria CASCADE',
  );
  id = (await new AdminProvisioner(operator).create(roster, email, password))
    .id;
  now = 0;
  delivery = { send: vi.fn(async () => {}) };
});
afterAll(async () => {
  await app.end();
  await operator.end();
});

it('confirma con contraseña y código real del coordinador, sin sesión ni desafío LOGIN_ADMIN', async () => {
  expect(await verify()).toEqual({
    status: 'confirmed',
    id,
    emailConfirmed: true,
  });
  expect(delivery.send).toHaveBeenCalledExactlyOnceWith(email, '123456');
  const s = await state();
  expect(s.correo_confirmado_en).toBeInstanceOf(Date);
  expect(s.version).toBe('2');
  expect(
    (await operator.query('SELECT * FROM criterika.sesiones')).rowCount,
  ).toBe(0);
  expect(
    (await operator.query('SELECT * FROM criterika.desafios_verificacion'))
      .rowCount,
  ).toBe(0);
  const audit = (
    await operator.query(
      'SELECT * FROM criterika.eventos_auditoria ORDER BY ocurrido_en',
    )
  ).rows;
  expect(audit).toHaveLength(2);
  expect(audit[1]).toMatchObject({
    actor_tipo: 'MANTENIMIENTO',
    accion: 'UPDATE',
    recurso_tipo: 'cuentas',
    recurso_id: id,
  });
  expect(JSON.stringify(audit)).not.toContain('123456');
  expect(JSON.stringify(audit)).not.toContain(password);
});

it('contraseña incorrecta no envía correo ni confirma', async () => {
  await expect(
    make().verify(
      roster,
      email,
      'Contraseña incorrecta ficticia',
      async () => '123456',
    ),
  ).rejects.toThrow('ADMIN_PASSWORD_REJECTED');
  expect(delivery.send).not.toHaveBeenCalled();
  expect((await state()).correo_confirmado_en).toBeNull();
});

it('cinco códigos inválidos no cambian la cuenta', async () => {
  const read = vi.fn(async () => '000000');
  await expect(verify(read)).rejects.toThrow('ADMIN_EMAIL_CODE_REJECTED');
  expect(read).toHaveBeenCalledTimes(5);
  expect((await state()).correo_confirmado_en).toBeNull();
});

it('un código vencido y la cancelación dejan la cuenta sin confirmar', async () => {
  await expect(
    verify(async () => {
      now = 600000;
      return '123456';
    }),
  ).rejects.toThrow('ADMIN_EMAIL_CODE_EXPIRED');
  now = 0;
  await expect(
    verify(async () => {
      throw new Error('INPUT_CANCELLED');
    }),
  ).rejects.toThrow('INPUT_CANCELLED');
  expect((await state()).correo_confirmado_en).toBeNull();
});

it('rechazo SMTP no confirma ni pide código y sanitiza el error del proveedor', async () => {
  delivery.send.mockRejectedValueOnce(
    new Error('smtp://ficticio:secreto@example.invalid'),
  );
  const read = vi.fn(async () => '123456');
  await expect(verify(read)).rejects.toThrow('ADMIN_EMAIL_DELIVERY_FAILED');
  expect(read).not.toHaveBeenCalled();
  expect((await state()).correo_confirmado_en).toBeNull();
});

it('una confirmación repetida no envía otro correo ni cambia fecha, versión o auditoría', async () => {
  await verify();
  const before = await state();
  expect(await verify()).toEqual({
    status: 'already_confirmed',
    id,
    emailConfirmed: true,
  });
  expect(await state()).toEqual(before);
  expect(delivery.send).toHaveBeenCalledTimes(1);
  expect(
    (await operator.query('SELECT * FROM criterika.eventos_auditoria'))
      .rowCount,
  ).toBe(2);
});

it('rechaza cambios en la contraseña observada mientras se recibe el correo', async () => {
  delivery.send.mockImplementationOnce(async () => {
    await runner.run(context(), (tx) =>
      tx.query(
        "UPDATE criterika.cuentas SET contrasena_hash='$argon2id$FICTICIO_CAMBIADO' WHERE id=$1",
        [id],
      ),
    );
  });
  await expect(verify()).rejects.toThrow('ADMIN_ACCOUNT_CHANGED');
  expect((await state()).correo_confirmado_en).toBeNull();
});

it('el rol de aplicación no puede ejecutar confirmación de mantenimiento', async () => {
  await expect(
    make(app).verify(roster, email, password, async () => '123456'),
  ).rejects.toMatchObject({ code: '42501' });
  expect(delivery.send).not.toHaveBeenCalled();
});

it('si falla la auditoría revierte fecha y versión', async () => {
  await operator.query(
    'ALTER TABLE criterika.eventos_auditoria ADD CONSTRAINT prueba_confirmacion_falla CHECK(false) NOT VALID',
  );
  try {
    await expect(verify()).rejects.toMatchObject({ code: '23514' });
    expect(await state()).toMatchObject({
      correo_confirmado_en: null,
      version: '1',
    });
  } finally {
    await operator.query(
      'ALTER TABLE criterika.eventos_auditoria DROP CONSTRAINT prueba_confirmacion_falla',
    );
  }
});

it('vuelve a comprobar caducidad después de obtener el bloqueo y revierte si vence al escribir', async () => {
  const repository = new BootstrapAdminEmailRepository();
  const observed = await runner.run(context(), (tx) =>
    repository.find(tx, email),
  );
  let checks = 0;
  await expect(
    runner.run(context(), (tx) =>
      repository.confirm(tx, observed!, () => ++checks === 1),
    ),
  ).rejects.toThrow('ADMIN_EMAIL_CODE_EXPIRED');
  expect(await state()).toMatchObject({
    correo_confirmado_en: null,
    version: '1',
  });
});

it('dos confirmaciones concurrentes conservan una sola fecha y un solo UPDATE auditado', async () => {
  const outcomes = await Promise.all([verify(), verify()]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([
    'already_confirmed',
    'confirmed',
  ]);
  expect((await state()).version).toBe('2');
  expect(
    (
      await operator.query(
        "SELECT * FROM criterika.eventos_auditoria WHERE accion='UPDATE'",
      )
    ).rowCount,
  ).toBe(1);
});
