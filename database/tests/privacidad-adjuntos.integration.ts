import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { RegistrationTransactionLocks } from '../../src/infrastructure/registration/registration-transaction-locks.js';
import { RegistrationUnitOfWork } from '../../src/infrastructure/registration/registration-unit-of-work.js';
import type { MediaObjects } from '../../src/modules/media/media-objects.port.js';
import { PostgresPlayerMediaRepository } from '../../src/modules/media/repositories/player-media.repository.js';
import { PrivacyAttachmentService } from '../../src/modules/privacy/privacy-attachments.js';
import { PostgresPrivacyEvidenceRepository } from '../../src/modules/privacy/repositories/privacy-evidence.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { PostgresPlayerSessionRepository } from '../../src/modules/security/repositories/registration-session.repository.js';
import { authHarness, OTHER_PLAYER_ID, PLAYER_ID } from './helpers/auth-harness.js';
import { waitForBlockedBy } from './helpers/observed-blocker.js';

const h = authHarness();
const stored = new Map<string, Buffer>();
let storageDown = false;
const objects: MediaObjects = {
  prefix: 'privacy/',
  async put(key, body) {
    if (storageDown) throw new Error('almacenamiento caído');
    if (stored.has(key)) throw new Error('clave repetida');
    stored.set(key, body);
  },
  async read(key) {
    const body = stored.get(key);
    if (!body) throw new Error('ausente');
    return body;
  },
};
let intakeActive = true;
const service = new PrivacyAttachmentService({
  runner: h.runner,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  unitOfWork: new RegistrationUnitOfWork(
    h.runner,
    h.idempotency,
    new PostgresPlayerSessionRepository(),
    new RegistrationTransactionLocks({} as never, {} as never),
  ),
  publicIdempotency: h.idempotency,
  intake: {
    stillActive: async (_tx, id) =>
      intakeActive && id === CREDENTIAL ? ADDRESS : null,
  },
  evidence: new PostgresPrivacyEvidenceRepository(),
  objects,
});
const CREDENTIAL = '00000000-0000-4000-8000-0000000000e1';
const ADDRESS = 'persona@example.invalid';
const intakeActor = {
  kind: 'intake' as const,
  intake: { credentialId: CREDENTIAL, email: ADDRESS },
};

function pdf(): Buffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
  ];
  let text = '%PDF-1.7\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(text.length);
    text += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = text.length;
  text +=
    `xref\n0 4\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

async function caseFor(holder: string | null, email: string, state = 'RECIBIDA') {
  const id = randomUUID();
  await h.asOperator([
    [
      `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,estado,limite_respuesta_en)
       VALUES($1::uuid,$1::uuid::text,$2,'Persona',$3,'ACCESO','TODOS_MIS_DATOS','Solicitud de prueba.',$4,now()+interval '20 days')`,
      [id, holder, email, state],
    ],
  ]);
  return id;
}
const files = async () =>
  (
    await h.operator.query(
      `SELECT a.id,a.uso,a.estado,a.propietario_cuenta_id,a.tipo_contenido,a.clave_objeto,a.eliminar_despues_de,ap.solicitud_id
       FROM criterika.archivos a LEFT JOIN criterika.adjuntos_privacidad ap ON ap.archivo_id=a.id ORDER BY a.creado_en,a.id`,
    )
  ).rows;
const attach = (
  actor: Parameters<PrivacyAttachmentService['attach']>[0],
  caseId: string,
  upload: Buffer = pdf(),
  key = randomUUID(),
) => service.attach(actor, { caseId, upload, key, requestId: randomUUID() });

beforeAll(() => h.prepare());
beforeEach(async () => {
  stored.clear();
  storageDown = false;
  intakeActive = true;
  await h.reset();
});
afterAll(() => h.close());

describe('adjuntos de evidencia de privacidad', () => {
  it('canal externo: 201 MediaInfo, objeto privado bajo el prefijo, sin propietario y con replay', async () => {
    const caseId = await caseFor(null, 'Persona@Example.invalid');
    const key = randomUUID();
    const first = await attach(intakeActor, caseId, pdf(), key);
    expect(first).toMatchObject({
      status: 201,
      replayed: false,
      body: {
        id: expect.any(String),
        tipoContenido: 'application/pdf',
        bytes: pdf().length,
        ancho: null,
        alto: null,
      },
    });
    expect(await attach(intakeActor, caseId, pdf(), key)).toEqual({
      ...first,
      replayed: true,
    });
    const active = (await files()).filter((f) => f.estado === 'ACTIVO');
    expect(active).toEqual([
      expect.objectContaining({
        id: (first.body as { id: string }).id,
        uso: 'EVIDENCIA_PRIVACIDAD',
        propietario_cuenta_id: null,
        solicitud_id: caseId,
        eliminar_despues_de: null,
      }),
    ]);
    expect(active[0].clave_objeto).toMatch(/^privacy\/media\/evidence\/[0-9a-f-]{36}$/);
    expect(stored.get(active[0].clave_objeto)?.equals(pdf())).toBe(true);
  });

  it('jugador: imagen recodificada en su expediente; solo él la lee por la regla de evidencia', async () => {
    const me = await h.authenticate((await h.login()).accessToken);
    const caseId = await caseFor(PLAYER_ID, 'jugador@example.invalid');
    const png = await sharp({
      create: { width: 4, height: 3, channels: 3, background: '#000' },
    })
      .png()
      .toBuffer();
    const result = await attach({ kind: 'player', player: me }, caseId, png);
    expect(result).toMatchObject({
      status: 201,
      body: { tipoContenido: 'image/png', ancho: 4, alto: 3 },
    });
    const id = (result.body as { id: string }).id;
    const media = new PostgresPlayerMediaRepository();
    const readable = await h.runner.read((tx) =>
      media.findReadable(tx, PLAYER_ID, id),
    );
    expect(readable?.contentType).toBe('image/png');
    expect(
      await h.runner.read((tx) => media.findReadable(tx, OTHER_PLAYER_ID, id)),
    ).toBeNull();
  });

  it('expediente ajeno (otra cuenta u otro correo): 404 y nada queda activo ni vinculado', async () => {
    const other = await h.authenticate(
      (await h.login('otra@example.invalid')).accessToken,
    );
    const caseId = await caseFor(PLAYER_ID, 'jugador@example.invalid');
    expect(
      await attach({ kind: 'player', player: other }, caseId),
    ).toMatchObject({ status: 404 });
    expect(await attach(intakeActor, caseId)).toMatchObject({ status: 404 });
    expect(
      await attach(intakeActor, randomUUID()),
    ).toMatchObject({ status: 404 });
    expect((await files()).filter((f) => f.estado === 'ACTIVO')).toEqual([]);
    expect(stored.size).toBe(0);
  });

  it('archivo no permitido 415, contenido activo 422, cerrado 409, sexto 422, sin efectos', async () => {
    const caseId = await caseFor(null, ADDRESS);
    expect(
      await attach(intakeActor, caseId, Buffer.from('<script>x</script>')),
    ).toMatchObject({ status: 415 });
    const active = Buffer.from(
      pdf().toString('latin1').replace('/Pages 2 0 R', '/Pages 2 0 R /OpenAction << /S /JavaScript /JS (x) >>'),
      'latin1',
    );
    expect(await attach(intakeActor, caseId, active)).toMatchObject({
      status: 422,
      body: { errors: [expect.objectContaining({ path: 'archivo' })] },
    });
    for (let i = 0; i < 5; i++)
      expect((await attach(intakeActor, caseId)).status).toBe(201);
    expect(await attach(intakeActor, caseId)).toMatchObject({
      status: 422,
      body: { errors: [expect.objectContaining({ code: 'TOO_MANY' })] },
    });
    const closed = await caseFor(null, ADDRESS, 'COMPLETADA');
    expect(await attach(intakeActor, closed)).toMatchObject({ status: 409 });
    const all = await files();
    expect(all.filter((f) => f.solicitud_id)).toHaveLength(5);
    // What was staged and refused stays pending with a deadline for the purge worker.
    for (const f of all.filter((x) => !x.solicitud_id))
      expect(f).toMatchObject({ estado: 'PENDIENTE_BORRADO' });
  });

  it('credencial vencida 401 y almacenamiento caído 503, sin adjuntar', async () => {
    const caseId = await caseFor(null, ADDRESS);
    intakeActive = false;
    expect(await attach(intakeActor, caseId)).toMatchObject({ status: 401 });
    intakeActive = true;
    storageDown = true;
    expect(await attach(intakeActor, caseId)).toMatchObject({ status: 503 });
    expect((await files()).filter((f) => f.solicitud_id)).toEqual([]);
  });

  it('concurrencia: con cuatro adjuntos, dos subidas simultáneas esperan el bloqueo y solo una entra', async () => {
    const caseId = await caseFor(null, ADDRESS);
    for (let i = 0; i < 4; i++) await attach(intakeActor, caseId);
    const blocker = await h.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=$1 FOR UPDATE',
        [caseId],
      );
      const pid = (
        await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0].pid;
      const a = attach(intakeActor, caseId);
      const b = attach(intakeActor, caseId);
      await waitForBlockedBy(h.operator, pid);
      await blocker.query('COMMIT');
      const results = await Promise.all([a, b]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    expect((await files()).filter((f) => f.solicitud_id)).toHaveLength(5);
  });
});
