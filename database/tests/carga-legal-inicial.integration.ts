import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { AdminProvisioner } from '../../src/operations/admin/provision-admin.js';
import { AdminEmailVerifier } from '../../src/operations/admin/verify-admin-email.js';
import { BootstrapEmailCode } from '../../src/operations/admin/bootstrap-email-code.js';
import { InitialLegalPublisher } from '../../src/operations/legal/publish-initial-legal.js';
import {
  legalHash,
  legalPackageFingerprint,
  type LegalPackage,
} from '../../src/operations/legal/legal-package.js';
import { PostgresLegalRegistrationRepository } from '../../src/modules/legal/repositories/registration-legal.repository.js';

function local(name: string) {
  const u = new URL(process.env[name] ?? 'invalid:');
  if (
    !['postgres:', 'postgresql:'].includes(u.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(u.pathname)
  )
    throw new Error('Solo base local desechable de pruebas.');
  return u;
}
const appUrl = local('PERSISTENCE_TEST_URL'),
  operatorUrl = local('PERSISTENCE_TEST_ADMIN_URL');
if (
  appUrl.host !== operatorUrl.host ||
  appUrl.pathname !== operatorUrl.pathname ||
  appUrl.username === operatorUrl.username
)
  throw new Error('Separar operador y aplicación.');
const operator = new Pool({
  connectionString: operatorUrl.toString(),
  options: '-c role=criterika_owner',
  max: 4,
  statement_timeout: 6000,
});
const app = new Pool({
  connectionString: appUrl.toString(),
  max: 2,
  statement_timeout: 6000,
});
const runner = new TransactionRunner(operator);
const roster = {
  administradores: ['uno', 'dos', 'tres'].map((n) => ({
    correo: n + '@example.invalid',
    nombre: n,
    apellidos: 'Prueba',
  })),
};
const email = 'uno@example.invalid',
  password = 'Contraseña ficticia legal 583294';
const privacy = {
  responsibleName: 'Responsable ficticio',
  contactEmail: 'contacto@example.invalid',
  postalAddress: 'Domicilio ficticio',
};
let actor: string, now: number, bundle: LegalPackage;
let delivery: {
  send: ReturnType<typeof vi.fn<(to: string, code: string) => Promise<void>>>;
};
const code = () =>
  new BootstrapEmailCode(
    () => now,
    () => '123456',
  );
const make = (pool = operator) =>
  new InitialLegalPublisher(
    pool,
    privacy,
    delivery,
    undefined,
    code,
    () => now,
  );
const publish = (read = async () => '123456') =>
  make().publish(bundle, roster, email, password, read);
const context = () => ({
  tipo: 'MANTENIMIENTO' as const,
  requestId: randomUUID(),
  motivo: 'Operación ficticia para probar publicación inicial.',
});
const state = async () => ({
  documents: (
    await operator.query(
      'SELECT * FROM criterika.versiones_documentos_legales ORDER BY tipo',
    )
  ).rows,
  purposes: (
    await operator.query('SELECT * FROM criterika.finalidades ORDER BY codigo')
  ).rows,
  audit: (
    await operator.query(
      'SELECT * FROM criterika.eventos_auditoria ORDER BY id',
    )
  ).rows,
});
beforeEach(async () => {
  const { rows } = await operator.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
  );
  if (rows.length !== 54) throw new Error('Aplicar migración 0001 desechable.');
  await operator.query(
    'TRUNCATE ' +
      rows
        .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
        .join(',') +
      ' CASCADE',
  );
  actor = (await new AdminProvisioner(operator).create(roster, email, password))
    .id;
  now = 0;
  await new AdminEmailVerifier(
    operator,
    { send: async () => {} },
    undefined,
    code,
  ).verify(roster, email, password, async () => '123456');
  delivery = { send: vi.fn(async () => {}) };
  const text =
    '# Documento ficticio\n\nTexto legal ficticio suficientemente largo para la publicación transaccional de pruebas.\n';
  bundle = {
    estado: 'APROBADO',
    version: 'prueba-1',
    motivo: 'Primera publicación ficticia de documentos legales.',
    pendientesRevision: [],
    documents: [
      {
        tipo: 'AVISO_PRIVACIDAD',
        version: 'prueba-1',
        contenidoMarkdown: text,
        tipoCambio: 'CONTRACTUAL',
        finalidades: [
          {
            id: 'cuenta',
            descripcion: 'Operación ficticia de cuenta.',
            necesaria: true,
          },
        ],
      },
      {
        tipo: 'TERMINOS',
        version: 'prueba-1',
        contenidoMarkdown: text,
        tipoCambio: 'CONTRACTUAL',
        finalidades: [],
      },
    ],
    hashes: [legalHash(text), legalHash(text)],
    fingerprint: '',
  };
  bundle.fingerprint = legalPackageFingerprint(bundle);
});
afterAll(async () => {
  await operator.end();
  await app.end();
});

it('publica el par y sus finalidades con huellas exactas, hora SQL y auditoría del administrador', async () => {
  const result = await publish();
  expect(result.status).toBe('published');
  expect(result.documents).toHaveLength(2);
  const saved = await state();
  expect(saved.documents).toHaveLength(2);
  expect(saved.purposes).toHaveLength(1);
  expect(
    saved.documents.every(
      (d) => d.es_vigente && d.requiere_aceptacion && d.version_recurso === '2',
    ),
  ).toBe(true);
  expect(saved.documents[0].publicada_en).toEqual(
    saved.documents[1].publicada_en,
  );
  for (let i = 0; i < 2; i++)
    expect(Buffer.from(saved.documents[i].sha256).toString('hex')).toBe(
      bundle.hashes[i],
    );
  const events = saved.audit.filter((e) => e.recurso_tipo !== 'cuentas');
  expect(events.length).toBeGreaterThan(0);
  expect(
    events.every(
      (e) => e.actor_tipo === 'ADMINISTRADOR' && e.administrador_id === actor,
    ),
  ).toBe(true);
  expect(JSON.stringify(events)).not.toContain('123456');
  expect(JSON.stringify(events)).not.toContain(password);
  const reader = new PostgresLegalRegistrationRepository(privacy);
  expect(
    await new TransactionRunner(app).read((tx) =>
      reader.getCurrentSnapshot(tx),
    ),
  ).toMatchObject({ purposeCodes: ['cuenta'] });
});
it('bloquea borradores y revisiones pendientes antes del correo', async () => {
  bundle.estado = 'BORRADOR';
  await expect(publish()).rejects.toThrow('LEGAL_REVIEW_REQUIRED');
  bundle.estado = 'APROBADO';
  bundle.pendientesRevision = ['Revisión ficticia'];
  await expect(publish()).rejects.toThrow('LEGAL_REVIEW_REQUIRED');
  expect(delivery.send).not.toHaveBeenCalled();
  expect((await state()).documents).toHaveLength(0);
});
it('requiere contraseña y correo confirmado sin enviar antes de autenticar', async () => {
  await expect(
    make().publish(
      bundle,
      roster,
      email,
      'Contraseña incorrecta ficticia',
      async () => '123456',
    ),
  ).rejects.toThrow('LEGAL_ACTOR_AUTHENTICATION_REQUIRED');
  await runner.run(context(), (tx) =>
    tx.query(
      'UPDATE criterika.cuentas SET correo_confirmado_en=NULL WHERE id=$1',
      [actor],
    ),
  );
  await expect(publish()).rejects.toThrow(
    'LEGAL_ACTOR_AUTHENTICATION_REQUIRED',
  );
  expect(delivery.send).not.toHaveBeenCalled();
});
it('no escribe ante agotamiento, cancelación o rechazo SMTP', async () => {
  await expect(publish(async () => '000000')).rejects.toThrow(
    'LEGAL_APPROVAL_REJECTED',
  );
  await expect(
    publish(async () => {
      throw new Error('INPUT_CANCELLED');
    }),
  ).rejects.toThrow('INPUT_CANCELLED');
  delivery.send.mockRejectedValueOnce(
    new Error('SMTP con datos privados ficticios'),
  );
  await expect(publish()).rejects.toThrow('LEGAL_APPROVAL_DELIVERY_FAILED');
  expect((await state()).documents).toHaveLength(0);
});
it('el código de diez minutos no amplía la confirmación reciente de cinco minutos', async () => {
  await expect(
    publish(async () => {
      now = 300000;
      return '123456';
    }),
  ).rejects.toThrow('LEGAL_APPROVAL_EXPIRED');
  expect((await state()).documents).toHaveLength(0);
});
it('repetir el mismo paquete no modifica fecha, versión, finalidades o auditoría', async () => {
  await publish();
  const before = await state();
  expect((await publish()).status).toBe('already_published');
  expect(await state()).toEqual(before);
});
it('no reemplaza otro estado legal ni redefine códigos de finalidad existentes', async () => {
  await runner.run(context(), (tx) =>
    tx.query(
      "INSERT INTO criterika.finalidades(codigo,descripcion_base,necesaria) VALUES('cuenta','Otra finalidad ficticia',true)",
    ),
  );
  const before = await state();
  await expect(publish()).rejects.toThrow('LEGAL_PURPOSE_CONFLICT');
  expect(await state()).toEqual(before);
});
it('rechaza una nueva versión si ya se realizó la instalación inicial', async () => {
  await publish();
  const before = await state();
  bundle.version = 'prueba-2';
  for (const d of bundle.documents) d.version = bundle.version;
  bundle.fingerprint = legalPackageFingerprint(bundle);
  await expect(publish()).rejects.toThrow('LEGAL_INITIAL_STATE_CONFLICT');
  expect(await state()).toEqual(before);
});
it('falla la segunda publicación y revierte la primera, borradores, finalidades y auditoría', async () => {
  await operator.query(
    "ALTER TABLE criterika.versiones_documentos_legales ADD CONSTRAINT prueba_segunda_publicacion CHECK(tipo<>'TERMINOS' OR publicada_en IS NULL) NOT VALID",
  );
  const before = await state();
  try {
    await expect(publish()).rejects.toMatchObject({ code: '23514' });
    expect(await state()).toEqual(before);
  } finally {
    await operator.query(
      'ALTER TABLE criterika.versiones_documentos_legales DROP CONSTRAINT prueba_segunda_publicacion',
    );
  }
});
it('un error de auditoría revierte la instalación completa', async () => {
  await operator.query(
    'ALTER TABLE criterika.eventos_auditoria ADD CONSTRAINT prueba_auditoria_inicial CHECK(false) NOT VALID',
  );
  const before = await state();
  try {
    await expect(publish()).rejects.toMatchObject({ code: '23514' });
    expect(await state()).toEqual(before);
  } finally {
    await operator.query(
      'ALTER TABLE criterika.eventos_auditoria DROP CONSTRAINT prueba_auditoria_inicial',
    );
  }
});
it('dos instalaciones simultáneas confirman una sola pareja de documentos', async () => {
  const result = await Promise.all([publish(), publish()]);
  expect(result.map((r) => r.status).sort()).toEqual([
    'already_published',
    'published',
  ]);
  expect((await state()).documents).toHaveLength(2);
});
it('rechaza un cambio de contraseña ocurrido durante el envío del código', async () => {
  delivery.send.mockImplementationOnce(async () => {
    await runner.run(context(), (tx) =>
      tx.query(
        "UPDATE criterika.cuentas SET contrasena_hash='$argon2id$FICTICIO_CAMBIO' WHERE id=$1",
        [actor],
      ),
    );
  });
  await expect(publish()).rejects.toThrow('LEGAL_ACTOR_CHANGED');
  expect((await state()).documents).toHaveLength(0);
});
it('la copia revisada no cambia si un callback modifica el paquete original', async () => {
  const expected = bundle.documents[0].contenidoMarkdown;
  delivery.send.mockImplementationOnce(async () => {
    bundle.documents[0].contenidoMarkdown += 'Alteración';
  });
  await publish();
  expect((await state()).documents[0].contenido_markdown).toBe(expected);
});
it('rechaza el login SQL de aplicación antes de solicitar aprobación', async () => {
  await expect(
    make(app).publish(bundle, roster, email, password, async () => '123456'),
  ).rejects.toMatchObject({ code: '42501' });
  expect(delivery.send).not.toHaveBeenCalled();
});
