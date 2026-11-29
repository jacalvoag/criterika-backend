import { maintenanceFixturePool } from './helpers/maintenance-pool.js';
import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PrivacyCases } from '../../src/operations/privacy/privacy-cases.js';
import { DeletionWork } from '../../src/operations/privacy/deletion-work.js';
import type { VerifiedAdmin } from '../../src/modules/security/admin-session-verifier.js';
const { operator, player, actor } = legalPublicationFixture();
const runner = new TransactionRunner(maintenanceFixturePool()),
  cases = new PrivacyCases(runner);
let admin: VerifiedAdmin;
let now: Date;
beforeEach(async () => {
  now = new Date();
  await operator.query(
    "INSERT INTO criterika.estados_tareas(nombre,estado) VALUES('ELIMINACIONES','PENDIENTE')",
  );
  await operator.query(
    'TRUNCATE control_sql.bloqueos_conservacion,control_sql.trabajos_eliminacion',
  );
  const sid = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en,identidad_confirmada_en) VALUES($1,$2,$3,$4,$5,$4)`,
    [
      sid,
      actor,
      Buffer.alloc(32, 5),
      new Date(+now - 1000),
      new Date(+now + 3600000),
    ],
  );
  admin = {
    accountId: actor,
    sessionId: sid,
    actor: { tipo: 'ADMINISTRADOR', actorId: actor },
    identityConfirmedAt: new Date(+now - 1000),
    permissions: ['ADMIN_PRIVACY'],
  };
});
async function approved(
  type: 'CANCELACION' | 'RECTIFICACION' | 'REVOCACION',
  changes?: Record<string, string>,
  purposes?: string[],
) {
  const r = await cases.receive(admin, {
    accountId: player,
    type,
    description: 'Petición ficticia de ejercicio de derechos.',
    rectifications: changes,
    purposes,
  });
  await cases.verifyIdentity(
    admin,
    r.id,
    'Acreditación ficticia contrastada presencialmente, sin documentos copiados.',
  );
  await cases.resolve(
    admin,
    r.id,
    'Procede conforme a la petición acreditada.',
    true,
  );
  return r.id;
}
it('no resuelve por conocer un UUID y registra la verificación separada de la resolución', async () => {
  const r = await cases.receive(admin, {
    accountId: player,
    type: 'CANCELACION',
    description: 'Petición ficticia de cancelación de datos.',
  });
  await expect(
    cases.resolve(
      admin,
      r.id,
      'Intento sin acreditar la identidad del titular.',
      true,
    ),
  ).rejects.toThrow('IDENTITY_VERIFICATION_REQUIRED');
  expect(
    (
      await operator.query(
        'SELECT count(*) FROM criterika.resoluciones_privacidad',
      )
    ).rows[0].count,
  ).toBe('0');
});
it('rectifica solo los campos aprobados, audita y repite sin otro efecto', async () => {
  const id = await approved('RECTIFICACION', { nombre: 'Nombre corregido' });
  await cases.execute(
    admin,
    id,
    'Resolución notificada al canal verificado, referencia ficticia.',
  );
  const first = (
    await operator.query(
      'SELECT nombre,version FROM criterika.cuentas WHERE id=$1',
      [player],
    )
  ).rows[0];
  await cases.execute(
    admin,
    id,
    'Reintento de una resolución ya ejecutada, ficticio.',
  );
  expect(
    (
      await operator.query(
        'SELECT nombre,version FROM criterika.cuentas WHERE id=$1',
        [player],
      )
    ).rows[0],
  ).toEqual(first);
  expect(first.nombre).toBe('Nombre corregido');
  expect(
    Number(
      (
        await operator.query(
          "SELECT count(*) FROM criterika.eventos_auditoria WHERE actor_tipo='ADMINISTRADOR' AND recurso_tipo='resoluciones_privacidad'",
        )
      ).rows[0].count,
    ),
  ).toBe(1);
});
it('cancela por fases, espera al proveedor y conserva el control externo tras el borrado físico', async () => {
  const id = await approved('CANCELACION');
  const fileId = randomUUID();
  await operator.query(
    `INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,sha256,estado) VALUES($1,$2,'EVIDENCIA_PRIVACIDAD','application/pdf',1,$3,'ACTIVO')`,
    [fileId, 'privacy/' + fileId, Buffer.alloc(32, 3)],
  );
  await operator.query(
    'INSERT INTO criterika.adjuntos_privacidad(solicitud_id,archivo_id) VALUES($1,$2)',
    [id, fileId],
  );

  const result = await cases.execute(
    admin,
    id,
    'Resolución comunicada al titular por canal verificado, ficticio.',
  );
  const storage = { delete: vi.fn().mockResolvedValue('DELETED') },
    ledger = { record: vi.fn().mockResolvedValue(undefined) };
  const worker = new DeletionWork(runner, storage, ledger);
  expect(await worker.cycle()).toMatchObject({
    completed: 0,
    pending: 1,
    failures: [],
  });
  expect(
    (
      await operator.query(
        'SELECT situacion_operativa FROM criterika.cuentas WHERE id=$1',
        [player],
      )
    ).rows[0].situacion_operativa,
  ).toBe('CANCELACION_EN_PROCESO');
  await cases.providerReceipt(
    admin,
    'jobId' in result ? result.jobId : '',
    Buffer.from(
      'Ficticio: Brevo y Gmail revisados y datos eliminados, recibo de prueba.',
    ),
  );
  const done = await worker.cycle();
  expect(done).toMatchObject({ completed: 1, pending: 0, failures: [] });
  expect(
    (
      await operator.query('SELECT id FROM criterika.cuentas WHERE id=$1', [
        player,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await operator.query(
        'SELECT purga_confirmada_en,expira_en FROM criterika.controles_eliminacion WHERE sujeto_tecnico_id=$1',
        [player],
      )
    ).rows[0].purga_confirmada_en,
  ).toBeInstanceOf(Date);
  expect(storage.delete).toHaveBeenCalledWith('privacy/' + fileId);
  expect(
    (
      await operator.query('SELECT 1 FROM criterika.archivos WHERE id=$1', [
        fileId,
      ])
    ).rowCount,
  ).toBe(0);
  expect(ledger.record).toHaveBeenCalled();
  expect(await worker.cycle()).toMatchObject({ completed: 0, pending: 0 });
});
it('un fallo del registro externo impide el hard delete y deja error sanitizado recuperable', async () => {
  const id = await approved('CANCELACION');
  await cases.execute(
    admin,
    id,
    'Notificación ficticia previa a la ejecución de cancelación.',
  );
  const worker = new DeletionWork(
    runner,
    { delete: vi.fn() },
    { record: vi.fn().mockRejectedValue(new Error('secreto SQL')) },
  );
  expect(await worker.cycle()).toMatchObject({
    completed: 0,
    pending: 1,
    failures: ['DELETION_EXTERNAL_OR_DATABASE_FAILED'],
  });
  expect(
    (
      await operator.query('SELECT id FROM criterika.cuentas WHERE id=$1', [
        player,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await operator.query(
        'SELECT codigo_error FROM control_sql.trabajos_eliminacion',
      )
    ).rows[0].codigo_error,
  ).not.toContain('secreto');
});
it('exporta únicamente el titular acreditado, sin credenciales ni secretos', async () => {
  const { PersonalExport } =
    await import('../../src/operations/privacy/personal-export.js');
  const request = await cases.receive(admin, {
    accountId: player,
    type: 'ACCESO',
    description: 'Solicitud ficticia de acceso a mis datos personales.',
  });
  const exporter = new PersonalExport(runner, {
    read: vi.fn().mockRejectedValue(new Error('No hay archivos')),
  });
  await expect(exporter.ofCase(admin, request.id)).rejects.toThrow(
    'IDENTITY_VERIFICATION_REQUIRED',
  );
  await cases.verifyIdentity(
    admin,
    request.id,
    'Acreditación presencial ficticia y proporcional comprobada.',
  );
  await cases.resolve(
    admin,
    request.id,
    'Acceso procedente al conjunto de datos propios.',
    true,
  );
  const result = await exporter.ofCase(admin, request.id);
  expect(result.versionFormato).toBe('1.0');
  expect((result.usuario as { id: string }).id).toBe(player);
  const text = JSON.stringify(result);
  expect(text).not.toMatch(
    /contrasena|refresh_hash|token|huella_solicitud|clave_objeto/,
  );
  expect(text).not.toContain(actor);
});
it('revierte el trámite si la sesión vence mientras espera la cuenta del titular', async () => {
  const { waitForBlockedBy } = await import('./helpers/observed-blocker.js');
  const blocker = await operator.connect();
  let time = now;
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
      [player],
    );
    pending = cases.receive(
      admin,
      {
        accountId: player,
        type: 'CANCELACION',
        description:
          'Solicitud ficticia que debe revertirse al vencer la sesión.',
      },
      () => time,
    );
    void pending.catch(() => {});
    await waitForBlockedBy(
      operator,
      Number(
        (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      ),
    );
    time = new Date(+now + 2 * 3600000);
    await blocker.query('COMMIT');
    await expect(pending).rejects.toThrow('RECENT_AUTHENTICATION_REQUIRED');
    expect(
      (
        await operator.query(
          'SELECT count(*) FROM criterika.solicitudes_privacidad',
        )
      ).rows[0].count,
    ).toBe('0');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending?.catch(() => {});
  }
});
it('no inicia una cancelación cuando hay un bloqueo justificado de una aceptación', async () => {
  const { ConservationHolds } =
    await import('../../src/operations/privacy/conservation-holds.js');
  const a = (
    await operator.query(
      'SELECT id FROM criterika.aceptaciones_legales WHERE cuenta_id=$1',
      [player],
    )
  ).rows[0];
  // Existing fixture may have no acceptance: create one from its published pair.
  let acceptanceId = a?.id as string | undefined;
  if (!acceptanceId) {
    const docs = (
      await operator.query(
        'SELECT id,tipo FROM criterika.versiones_documentos_legales',
      )
    ).rows;
    acceptanceId = randomUUID();
    await operator.query(
      `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip) VALUES($1,$2,$3,$4,true,true,$5,'192.0.2.2')`,
      [
        acceptanceId,
        player,
        docs.find((d) => d.tipo === 'TERMINOS')!.id,
        docs.find((d) => d.tipo === 'AVISO_PRIVACIDAD')!.id,
        now,
      ],
    );
  }
  await new ConservationHolds(runner).apply(admin, {
    category: 'ACEPTACIONES_IP',
    resourceId: acceptanceId,
    reason: 'Conservación ficticia por controversia sobre evidencia.',
    expiresAt: new Date(+now + 86400000),
  });
  const id = await approved('CANCELACION');
  await expect(
    cases.execute(
      admin,
      id,
      'Notificación ficticia de resolución procedente de cancelación.',
    ),
  ).rejects.toThrow('ERASURE_HELD');
  expect(
    (
      await operator.query(
        'SELECT situacion_operativa FROM criterika.cuentas WHERE id=$1',
        [player],
      )
    ).rows[0].situacion_operativa,
  ).toBe('HABILITADA');
});
it('no acepta el recibo de proveedores hasta drenar un envío de seguridad anterior', async () => {
  const { waitForBlockedBy } = await import('./helpers/observed-blocker.js');
  const id = await approved('CANCELACION');
  const result = await cases.execute(
    admin,
    id,
    'Notificación ficticia al titular anterior a la supresión.',
  );
  const jobId = 'jobId' in result ? result.jobId : '';
  const blocker = await operator.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('criterika:security-mail:'||$1::uuid::text,0))",
      [player],
    );
    const worker = new DeletionWork(
      runner,
      { delete: vi.fn() },
      { record: vi.fn().mockResolvedValue(undefined) },
    );
    pending = worker.cycle();
    void pending.catch(() => {});
    await waitForBlockedBy(
      operator,
      Number(
        (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      ),
    );
    await expect(
      cases.providerReceipt(
        admin,
        jobId,
        Buffer.from(
          'Recibo ficticio prematuro que aún no acredita el envío previo.',
        ),
      ),
    ).rejects.toThrow('JOB_NOT_FOUND');
    await blocker.query('COMMIT');
    expect(await pending).toMatchObject({ pending: 1, failures: [] });
    await expect(
      cases.providerReceipt(
        admin,
        jobId,
        Buffer.from(
          'Recibo ficticio comprobado después de drenar envíos anteriores.',
        ),
      ),
    ).resolves.toEqual({ recorded: true });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending?.catch(() => {});
  }
});
