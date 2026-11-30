import { randomUUID } from 'node:crypto';
import { maintenanceFixturePool } from './helpers/maintenance-pool.js';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { PublicRegistrationIdempotency } from '../../src/database/public-registration-idempotency.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { RegistrationTransactionLocks } from '../../src/infrastructure/registration/registration-transaction-locks.js';
import { RegistrationUnitOfWork } from '../../src/infrastructure/registration/registration-unit-of-work.js';
import { SecurityMailProtection } from '../../src/infrastructure/registration/security-mail-protection.js';
import { SecurityMailWorker } from '../../src/infrastructure/registration/security-mail-worker.js';
import { PostgresSecurityMailRepository } from '../../src/modules/auth/repositories/security-mail.repository.js';
import { EmailConfirmationService } from '../../src/modules/privacy/email-confirmation.js';
import { PostgresEmailConfirmationRepository } from '../../src/modules/privacy/repositories/email-confirmation.repository.js';
import { PostgresPlayerSessionRepository } from '../../src/modules/security/repositories/registration-session.repository.js';
import type { VerifiedAdmin } from '../../src/modules/security/admin-session-verifier.js';
import { PrivacyCases } from '../../src/operations/privacy/privacy-cases.js';

const { operator, player, actor } = legalPublicationFixture();
const pool = maintenanceFixturePool();
const runner = new TransactionRunner(pool);
const cases = new PrivacyCases(runner);
const protection = new SecurityMailProtection(
  Buffer.alloc(32, 51),
  Buffer.alloc(32, 52),
);
const unitOfWork = new RegistrationUnitOfWork(
  runner,
  new PublicRegistrationIdempotency(Buffer.alloc(32, 53), Buffer.alloc(32, 54)),
  new PostgresPlayerSessionRepository(),
  new RegistrationTransactionLocks({} as never, {} as never),
);
let now = new Date();
const clock = () => now;
const confirmations = new EmailConfirmationService({
  unitOfWork,
  idempotency: new PublicRegistrationIdempotency(
    Buffer.alloc(32, 53),
    Buffer.alloc(32, 54),
  ),
  protection,
  confirmations: new PostgresEmailConfirmationRepository(),
  clock,
});
const sent: { to: string; text: string }[] = [];
const worker = new SecurityMailWorker(
  pool,
  new PostgresSecurityMailRepository(),
  protection,
  { send: async (m: { to: string; text: string }) => void sent.push(m) } as never,
);
const NEW_EMAIL = 'nuevo@example.invalid';
let admin: VerifiedAdmin;
let session: string;

beforeEach(async () => {
  now = new Date();
  sent.length = 0;
  await operator.query(
    "INSERT INTO criterika.estados_tareas(nombre,estado) VALUES('ELIMINACIONES','PENDIENTE') ON CONFLICT DO NOTHING",
  );
  const sid = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en,identidad_confirmada_en) VALUES($1,$2,$3,$4,$5,$4)`,
    [sid, actor, Buffer.alloc(32, 5), new Date(+now - 1000), new Date(+now + 3600000)],
  );
  admin = {
    accountId: actor,
    sessionId: sid,
    actor: { tipo: 'ADMINISTRADOR', actorId: actor },
    identityConfirmedAt: new Date(+now - 1000),
    permissions: ['ADMIN_PRIVACY'],
  };
  session = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en) VALUES($1,$2,$3,$4,$5)`,
    [session, player, Buffer.alloc(32, 6), new Date(+now - 1000), new Date(+now + 3600000)],
  );
});

/** A case admitted through the player route: CORREO is stored as `correo`. */
async function approvedEmailRectification() {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,rectificaciones_solicitadas,limite_respuesta_en)
     VALUES($1::uuid,$1::uuid::text,$2,'Nombre ficticio','persona@example.invalid','RECTIFICACION','DATOS_ESPECIFICOS','Corregir correo y nombre.',$3,now()+interval '20 days')`,
    [
      id,
      player,
      JSON.stringify([
        { campo: 'correo', valor: NEW_EMAIL },
        { campo: 'nombre', valor: 'Nombre corregido' },
      ]),
    ],
  );
  await cases.verifyIdentity(admin, id, 'Acreditación ficticia contrastada sin copiar documentos.');
  await cases.resolve(admin, id, 'Procede conforme a la petición acreditada.', true);
  return id;
}
const account = async () =>
  (
    await operator.query(
      'SELECT nombre,correo_normalizado,correo_presentacion,correo_confirmado_en,version FROM criterika.cuentas WHERE id=$1',
      [player],
    )
  ).rows[0];
const caseState = async (id: string) =>
  (
    await operator.query(
      'SELECT estado FROM criterika.solicitudes_privacidad WHERE id=$1',
      [id],
    )
  ).rows[0].estado;
const challenges = async (id: string) =>
  (
    await operator.query(
      `SELECT id,clase,cuenta_id,correo_destino,usado_en,estado_envio FROM criterika.desafios_verificacion
       WHERE solicitud_privacidad_id=$1 ORDER BY creado_en,id`,
      [id],
    )
  ).rows;
/** Lets the worker arm and send the token; returns it from the captured mail. */
async function deliveredToken(): Promise<string> {
  await worker.drain(20, clock);
  const text = sent.at(-1)?.text ?? '';
  const token = /pec1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}/.exec(text)?.[0];
  if (!token) throw new Error('sin token');
  return token;
}
const confirm = (token: unknown, key = randomUUID()) =>
  confirmations.confirm({ token }, key, randomUUID());

describe('rectificación de correo aprobada y confirmada por el nuevo correo', () => {
  it('ejecutar aplica el resto, no cambia el correo y deja la confirmación pendiente al nuevo correo', async () => {
    const id = await approvedEmailRectification();
    expect(await cases.execute(admin, id, 'Notificación ficticia enviada.')).toEqual({
      status: 'EN_EJECUCION',
    });
    expect(await account()).toMatchObject({
      nombre: 'Nombre corregido',
      correo_normalizado: 'persona@example.invalid',
    });
    expect(await caseState(id)).toBe('EN_EJECUCION');
    expect(await challenges(id)).toEqual([
      expect.objectContaining({
        clase: 'CONFIRMACION_CORREO',
        cuenta_id: player,
        correo_destino: NEW_EMAIL,
        usado_en: null,
        estado_envio: 'PENDIENTE',
      }),
    ]);
    // Re-running the execution does not apply anything twice.
    expect(await cases.execute(admin, id, 'Notificación ficticia enviada.')).toEqual({
      status: 'EN_EJECUCION',
    });
  });

  it('el token del correo confirma: aplica, revoca sesiones, cierra el expediente; replay 204 y segundo uso 401', async () => {
    const id = await approvedEmailRectification();
    await cases.execute(admin, id, 'Notificación ficticia enviada.');
    const token = await deliveredToken();
    expect(sent[0].to).toBe(NEW_EMAIL);
    const before = await account();
    const key = randomUUID();
    expect(await confirm(token, key)).toEqual({
      status: 204,
      body: null,
      replayed: false,
    });
    const after = await account();
    expect(after).toMatchObject({
      correo_normalizado: NEW_EMAIL,
      correo_presentacion: NEW_EMAIL,
    });
    expect(after.correo_confirmado_en).not.toBeNull();
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    const { rows } = await operator.query(
      'SELECT revocada_en FROM criterika.sesiones WHERE id=$1',
      [session],
    );
    expect(rows[0].revocada_en).not.toBeNull();
    expect(await caseState(id)).toBe('COMPLETADA');
    expect((await challenges(id))[0].usado_en).not.toBeNull();
    const { rows: evidence } = await operator.query(
      `SELECT m.autor_tipo,m.mensaje_privado,r.id AS resolucion FROM criterika.comunicaciones_privacidad m
       JOIN criterika.resoluciones_privacidad r ON r.solicitud_id=m.solicitud_id
       WHERE m.solicitud_id=$1 AND m.autor_tipo='SISTEMA'`,
      [id],
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0].mensaje_privado).toContain(evidence[0].resolucion);
    expect(evidence[0].mensaje_privado).not.toContain(NEW_EMAIL);
    expect(await confirm(token, key)).toEqual({
      status: 204,
      body: null,
      replayed: true,
    });
    expect(await confirm(token)).toMatchObject({
      status: 401,
      body: { code: 'CODE_INVALID' },
    });
  });

  it('vencido: 401 CODE_EXPIRED sin cambios; el operador reemite y el anterior deja de valer', async () => {
    const id = await approvedEmailRectification();
    await cases.execute(admin, id, 'Notificación ficticia enviada.');
    const old = await deliveredToken();
    await operator.query(
      "UPDATE criterika.desafios_verificacion SET expira_en=$2::timestamptz-interval '1 second' WHERE solicitud_privacidad_id=$1",
      [id, now],
    );
    expect(await confirm(old)).toMatchObject({
      status: 401,
      body: { code: 'CODE_EXPIRED' },
    });
    expect((await account()).correo_normalizado).toBe('persona@example.invalid');
    await cases.execute(admin, id, 'Reenvío ficticio de la confirmación.');
    const fresh = await deliveredToken();
    expect(fresh).not.toBe(old);
    expect(await confirm(old)).toMatchObject({ status: 401 });
    expect((await confirm(fresh)).status).toBe(204);
  });

  it('correo ocupado al confirmar: 409 sin cambios; token ajeno o mal formado no aplica nada', async () => {
    const id = await approvedEmailRectification();
    await cases.execute(admin, id, 'Notificación ficticia enviada.');
    const token = await deliveredToken();
    await operator.query(
      `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento)
       VALUES(gen_random_uuid(),'JUGADOR',$1,$1,'$argon2id$FICTICIO_NO_AUTENTICABLE','Otra','Prueba','2000-01-01')`,
      [NEW_EMAIL],
    );
    expect(await confirm(token)).toMatchObject({
      status: 409,
      body: { code: 'STATE_CONFLICT' },
    });
    expect((await account()).correo_normalizado).toBe('persona@example.invalid');
    const forged = `pec1.${(await challenges(id))[0].id}.${'A'.repeat(43)}`;
    expect(await confirm(forged)).toMatchObject({ status: 401 });
    expect(await confirm('corto')).toMatchObject({ status: 422 });
    expect(
      await confirmations.confirm({ token, extra: 1 }, randomUUID(), randomUUID()),
    ).toMatchObject({ status: 422 });
  });

  it('expediente externo: verificar identidad exige vincular la cuenta titular', async () => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO criterika.solicitudes_privacidad(id,folio,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,limite_respuesta_en)
       VALUES($1::uuid,$1::uuid::text,'Representante','representante@example.invalid','ACCESO','TODOS_MIS_DATOS','Solicitud por representación.',now()+interval '20 days')`,
      [id],
    );
    await expect(
      cases.verifyIdentity(admin, id, 'Representación acreditada con poder notarial ficticio.'),
    ).rejects.toMatchObject({ code: 'HOLDER_REQUIRED' });
    await cases.verifyIdentity(
      admin,
      id,
      'Representación acreditada con poder notarial ficticio.',
      undefined,
      player,
    );
    const { rows } = await operator.query(
      'SELECT titular_cuenta_id,estado FROM criterika.solicitudes_privacidad WHERE id=$1',
      [id],
    );
    expect(rows[0]).toEqual({ titular_cuenta_id: player, estado: 'EN_REVISION' });
  });
});
