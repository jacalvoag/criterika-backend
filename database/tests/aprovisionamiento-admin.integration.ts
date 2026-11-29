import 'reflect-metadata';
import { Pool } from 'pg';
import { AdminProvisioner } from '../../src/operations/admin/provision-admin.js';
import { RegistrationPasswords } from '../../src/infrastructure/registration/registration-crypto.js';

function localUrl(name: string) {
  const url = new URL(process.env[name] ?? 'invalid:');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Solo se admite la base local desechable de persistencia.');
  return url;
}
const appUrl = localUrl('PERSISTENCE_TEST_URL');
const operatorUrl = localUrl('PERSISTENCE_TEST_ADMIN_URL');
if (
  appUrl.host !== operatorUrl.host ||
  appUrl.pathname !== operatorUrl.pathname ||
  appUrl.username === operatorUrl.username
)
  throw new Error(
    'Separar operador y aplicación sobre la misma base desechable.',
  );
const app = new Pool({
  connectionString: appUrl.toString(),
  max: 3,
  statement_timeout: 6000,
});
const operator = new Pool({
  connectionString: operatorUrl.toString(),
  options: '-c role=criterika_owner',
  max: 3,
  statement_timeout: 6000,
});
const provisioner = new AdminProvisioner(operator);
const passwords = new RegistrationPasswords();
const password = 'Contraseña ficticia para pruebas 4829';
const roster = {
  administradores: ['uno', 'dos', 'tres'].map((item) => ({
    correo: `${item}@example.invalid`,
    nombre: `Nombre ${item}`,
    apellidos: 'Prueba',
  })),
};

beforeEach(async () => {
  const { rows } = await operator.query(
    "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='criterika'",
  );
  if (rows[0].n !== 54)
    throw new Error('Aplicar migración 0001 en base desechable.');
  await operator.query(
    'TRUNCATE criterika.cuentas,criterika.eventos_auditoria CASCADE',
  );
});
afterAll(async () => {
  await app.end();
  await operator.end();
});

it('crea una cuenta sin confirmar, sin estado de jugador y con hash Argon2id verificable', async () => {
  const result = await provisioner.create(
    roster,
    'uno@example.invalid',
    password,
  );
  expect(result).toMatchObject({ status: 'created', emailConfirmed: false });
  const { rows } = await operator.query(
    'SELECT * FROM criterika.cuentas WHERE id=$1',
    [result.id],
  );
  expect(rows[0].rol).toBe('ADMINISTRADOR');
  expect(rows[0].correo_confirmado_en).toBeNull();
  expect(rows[0].contrasena_hash).not.toContain(password);
  expect(await passwords.verify(password, rows[0].contrasena_hash)).toBe(true);
  expect(
    (await operator.query('SELECT * FROM criterika.estados_jugador')).rowCount,
  ).toBe(0);
  const events = await operator.query(
    'SELECT * FROM criterika.eventos_auditoria WHERE recurso_id=$1',
    [result.id],
  );
  expect(events.rowCount).toBe(1);
  expect(events.rows[0]).toMatchObject({
    actor_tipo: 'MANTENIMIENTO',
    accion: 'INSERT',
    recurso_tipo: 'cuentas',
  });
  expect(events.rows[0].request_id).toBeTruthy();
  expect(events.rows[0].motivo).toContain('Aprovisionamiento');
  const audit = JSON.stringify(events.rows);
  expect(audit).not.toContain(password);
  expect(audit).not.toContain(rows[0].contrasena_hash);
  expect(audit).not.toContain('uno@example.invalid');
});

it('repetir no rota la contraseña, no reescribe la cuenta y no agrega auditoría', async () => {
  const created = await provisioner.create(
    roster,
    'uno@example.invalid',
    password,
  );
  const before = await operator.query('SELECT * FROM criterika.cuentas');
  expect(
    await provisioner.create(
      roster,
      'uno@example.invalid',
      'Otra contraseña ficticia 9283',
    ),
  ).toEqual({ ...created, status: 'existing' });
  expect(
    (await operator.query('SELECT * FROM criterika.cuentas')).rows,
  ).toEqual(before.rows);
  expect(
    (await operator.query('SELECT * FROM criterika.eventos_auditoria'))
      .rowCount,
  ).toBe(1);
});

it('rechaza el login de aplicación aunque tenga permiso SQL de insertar cuentas', async () => {
  await expect(
    new AdminProvisioner(app).create(roster, 'uno@example.invalid', password),
  ).rejects.toMatchObject({ code: '42501' });
  expect(
    (await operator.query('SELECT * FROM criterika.cuentas')).rowCount,
  ).toBe(0);
});

it('no convierte una cuenta de jugador en administrador', async () => {
  await operator.query(
    `BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Jugador ficticio para prueba');
    INSERT INTO criterika.cuentas(rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento)
    VALUES('JUGADOR','uno@example.invalid','uno@example.invalid','$argon2id$FICTICIO','Nombre uno','Prueba','2000-01-01'); COMMIT`,
  );
  await expect(
    provisioner.create(roster, 'uno@example.invalid', password),
  ).rejects.toThrow('ADMIN_ACCOUNT_CONFLICT');
});

it('rechaza un roster distinto de los administradores ya aprovisionados', async () => {
  await provisioner.create(roster, 'uno@example.invalid', password);
  const changed = structuredClone(roster);
  changed.administradores[0].correo = 'otro@example.invalid';
  await expect(
    provisioner.create(changed, 'dos@example.invalid', password),
  ).rejects.toThrow('ADMIN_ROSTER_CONFLICT');
});

it('no cambia nombres ni rehabilita una cuenta existente', async () => {
  await provisioner.create(roster, 'uno@example.invalid', password);
  const changed = structuredClone(roster);
  changed.administradores[0].nombre = 'Otro nombre';
  await expect(
    provisioner.create(changed, 'uno@example.invalid', password),
  ).rejects.toThrow('ADMIN_ACCOUNT_CONFLICT');
});

it('serializa tres creaciones concurrentes y una repetición sin superar tres identidades', async () => {
  const outcomes = await Promise.all(
    [...roster.administradores, roster.administradores[0]].map((person) =>
      provisioner.create(roster, person.correo, password),
    ),
  );
  expect(outcomes.filter((r) => r.status === 'created')).toHaveLength(3);
  expect(outcomes.filter((r) => r.status === 'existing')).toHaveLength(1);
  expect(
    (await operator.query('SELECT * FROM criterika.cuentas')).rowCount,
  ).toBe(3);
  expect(
    (await operator.query('SELECT * FROM criterika.eventos_auditoria'))
      .rowCount,
  ).toBe(3);
});

it('solo admite correos del manifiesto y contraseñas válidas', async () => {
  await expect(
    provisioner.create(roster, 'otro@example.invalid', password),
  ).rejects.toThrow('ADMIN_NOT_IN_ROSTER');
  await expect(
    provisioner.create(roster, 'uno@example.invalid', 'corta'),
  ).rejects.toThrow('ADMIN_PASSWORD_INVALID');
  expect(
    (await operator.query('SELECT * FROM criterika.cuentas')).rowCount,
  ).toBe(0);
});

it('revierte la cuenta si no puede registrar la auditoría', async () => {
  await operator.query(
    'ALTER TABLE criterika.eventos_auditoria ADD CONSTRAINT prueba_auditoria_falla CHECK(false) NOT VALID',
  );
  try {
    await expect(
      provisioner.create(roster, 'uno@example.invalid', password),
    ).rejects.toMatchObject({ code: '23514' });
    expect(
      (await operator.query('SELECT * FROM criterika.cuentas')).rowCount,
    ).toBe(0);
    expect(
      (await operator.query('SELECT * FROM criterika.eventos_auditoria'))
        .rowCount,
    ).toBe(0);
  } finally {
    await operator.query(
      'ALTER TABLE criterika.eventos_auditoria DROP CONSTRAINT prueba_auditoria_falla',
    );
  }
});

it('repetir preserva una confirmación existente sin fabricarla ni borrarla', async () => {
  const created = await provisioner.create(
    roster,
    'uno@example.invalid',
    password,
  );
  // Fixture-only evidence: production provisioning never executes this confirmation.
  await operator.query(`BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Confirmación ficticia para prueba');
    UPDATE criterika.cuentas SET correo_confirmado_en=transaction_timestamp() WHERE correo_normalizado='uno@example.invalid'; COMMIT`);
  const before = (await operator.query('SELECT * FROM criterika.cuentas')).rows;
  expect(
    await provisioner.create(roster, 'uno@example.invalid', password),
  ).toEqual({ ...created, status: 'existing', emailConfirmed: true });
  expect(
    (await operator.query('SELECT * FROM criterika.cuentas')).rows,
  ).toEqual(before);
});
