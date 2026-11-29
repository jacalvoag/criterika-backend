import { maintenanceFixturePool } from './helpers/maintenance-pool.js';
import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PostgresIntegralRetentionRepository } from '../../src/modules/system/repositories/integral-retention.repository.js';
import { PostgresFileDeletionRepository } from '../../src/modules/system/repositories/file-deletion.repository.js';
import { ConservationHolds } from '../../src/operations/privacy/conservation-holds.js';
import type { VerifiedAdmin } from '../../src/modules/security/admin-session-verifier.js';
const { operator, player, actor, terms, privacy } = legalPublicationFixture();
const runner = new TransactionRunner(maintenanceFixturePool()),
  repository = new PostgresIntegralRetentionRepository(),
  files = new PostgresFileDeletionRepository();
const holds = new ConservationHolds(runner);
const day = 86400000;
const work = <T>(fn: Parameters<TransactionRunner['run']>[1]) =>
  runner.run(
    {
      tipo: 'MANTENIMIENTO',
      requestId: randomUUID(),
      motivo: 'Prueba de retención.',
    },
    fn,
  ) as Promise<T>;
let now: Date;
let admin: VerifiedAdmin;
beforeEach(async () => {
  now = new Date();
  await operator.query('TRUNCATE control_sql.bloqueos_conservacion');
  const sessionId = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en,identidad_confirmada_en)
  VALUES($1,$2,$3,$4,$5,$4)`,
    [
      sessionId,
      actor,
      Buffer.alloc(32, 5),
      new Date(+now - 1000),
      new Date(+now + 3600000),
    ],
  );
  admin = {
    accountId: actor,
    sessionId,
    actor: { tipo: 'ADMINISTRADOR', actorId: actor },
    identityConfirmedAt: new Date(+now - 1000),
    permissions: ['ADMIN_PRIVACY'],
  };
});
async function acceptance(age: number) {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
 VALUES($1,$2,$3,$4,true,true,$5,'192.0.2.10')`,
    [id, player, terms, privacy, new Date(+now - age * day)],
  );
  return id;
}
it('elimina IP vencida y conserva evidencia y la IP aún necesaria', async () => {
  const expired = await acceptance(31),
    fresh = await acceptance(29);
  expect(await work((tx) => repository.purgeAcceptanceIps(tx, now, 10))).toBe(
    1,
  );
  const rows = (
    await operator.query(
      'SELECT id,ip FROM criterika.aceptaciones_legales ORDER BY aceptada_en',
    )
  ).rows;
  expect(rows).toEqual([
    { id: expired, ip: null },
    { id: fresh, ip: '192.0.2.10' },
  ]);
});
it('conservación justificada se audita, protege IP y solo se levanta con confirmación reciente', async () => {
  const id = await acceptance(31);
  const hold = await holds.apply(admin, {
    category: 'ACEPTACIONES_IP',
    resourceId: id,
    reason: 'Retención ficticia por una controversia concreta.',
    expiresAt: new Date(+now + day),
  });
  expect(await work((tx) => repository.purgeAcceptanceIps(tx, now, 10))).toBe(
    0,
  );
  expect(
    (
      await operator.query(
        "SELECT count(*) FROM criterika.eventos_auditoria WHERE recurso_tipo='bloqueos_conservacion' AND recurso_id=$1",
        [hold.id],
      )
    ).rows[0].count,
  ).toBe('1');
  await operator.query(
    'UPDATE criterika.sesiones SET identidad_confirmada_en=$2 WHERE id=$1',
    [admin.sessionId, new Date(+now - 6 * 60000)],
  );
  await expect(
    holds.lift(admin, hold.id, 'Resolución de la controversia ficticia.'),
  ).rejects.toThrow('RECENT_AUTHENTICATION_REQUIRED');
  await operator.query(
    'UPDATE criterika.sesiones SET identidad_confirmada_en=$2 WHERE id=$1',
    [admin.sessionId, new Date(Date.now() - 100)],
  );
  expect(
    await holds.lift(admin, hold.id, 'Resolución de la controversia ficticia.'),
  ).toEqual({ lifted: true });
  expect(
    await work((tx) => repository.purgeAcceptanceIps(tx, new Date(), 10)),
  ).toBe(1);
});
it('un bloqueo de cuenta protege sus eventos y expira sin extender expira_en', async () => {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.eventos_auditoria(id,actor_tipo,accion,recurso_tipo,recurso_id,request_id,resultado,ocurrido_en,expira_en)
 VALUES($1,'SISTEMA','UPDATE','cuentas',$2,$3,'CONFIRMADO',$4,$5)`,
    [
      id,
      player,
      randomUUID(),
      new Date(+now - 180 * day),
      new Date(+now - day),
    ],
  );
  await operator.query(
    'INSERT INTO criterika.auditoria_sujetos VALUES($1,$2)',
    [id, player],
  );
  await holds.apply(admin, {
    category: 'CUENTA',
    resourceId: player,
    reason: 'Conservación ficticia del expediente de esta cuenta.',
    expiresAt: new Date(+now + day),
  });
  expect(await work((tx) => repository.purgeAudit(tx, now, 100))).toBe(0);
  expect(
    await work((tx) =>
      repository.purgeAudit(tx, new Date(+now + day + 1), 100),
    ),
  ).toBeGreaterThanOrEqual(1);
  expect(
    (
      await operator.query(
        'SELECT 1 FROM criterika.eventos_auditoria WHERE id=$1',
        [id],
      )
    ).rowCount,
  ).toBe(0);
});
it('no permite modificar el fundamento ni aplicar un bloqueo sin administrador reciente', async () => {
  const bad = { ...admin, permissions: [] };
  await expect(
    holds.apply(bad, {
      category: 'CUENTA',
      resourceId: player,
      reason: 'Motivo ficticio suficientemente explicado.',
      expiresAt: new Date(+now + day),
    }),
  ).rejects.toThrow('OPERATION_FORBIDDEN');
  const hold = await holds.apply(admin, {
    category: 'CUENTA',
    resourceId: player,
    reason: 'Motivo ficticio suficientemente explicado.',
    expiresAt: new Date(+now + day),
  });
  await expect(
    operator.query(
      "UPDATE control_sql.bloqueos_conservacion SET fundamento='Motivo alterado sin operación autorizada' WHERE id=$1",
      [hold.id],
    ),
  ).rejects.toMatchObject({ code: '42501' });
});
it('un archivo reservado impide aplicar una conservación tardía y no permite nuevas referencias', async () => {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,sha256,estado,eliminar_despues_de) VALUES($1,$2,'EVIDENCIA_PRIVACIDAD','application/pdf',1,$3,'PENDIENTE_BORRADO',$4)`,
    [id, 'privacy/' + id, Buffer.alloc(32, 1), now],
  );
  const reservation = await work((tx) => files.reserve(tx, id, now));
  expect(reservation).not.toBeNull();
  await expect(
    holds.apply(admin, {
      category: 'ADJUNTOS',
      resourceId: id,
      reason: 'Motivo posterior a la reserva del borrado.',
      expiresAt: new Date(+now + day),
    }),
  ).rejects.toMatchObject({ code: '40001' });
  expect(
    await work((tx) =>
      files.markDeleted(
        tx,
        id,
        (reservation as { reservation: string }).reservation,
      ),
    ),
  ).toBe(true);
  expect(
    (
      await operator.query(
        'SELECT clave_objeto,sha256 FROM criterika.archivos WHERE id=$1',
        [id],
      )
    ).rows[0],
  ).toEqual({ clave_objeto: null, sha256: null });
});
it('coordina candidatos reales de IP, auditoría, ARCO, expediente y adjunto antes de declarar OK', async () => {
  const { IntegralRetentionService } =
    await import('../../src/modules/system/integral-retention.service.js');
  const { FileDeletionService } =
    await import('../../src/modules/system/file-deletion.service.js');
  const { PostgresTaskStatusRepository } =
    await import('../../src/modules/system/repositories/task-status.repository.js');
  await operator.query(
    "INSERT INTO criterika.estados_tareas(nombre,estado) VALUES('DEPURACION','PENDIENTE')",
  );
  const ip = await acceptance(40),
    caseId = randomUUID(),
    closedId = randomUUID(),
    challenge = randomUUID(),
    fileId = randomUUID(),
    eventId = randomUUID();
  await operator.query(
    `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,estado,recibida_en,limite_respuesta_en,expira_informacion_personal_en) VALUES($1,$1::uuid::text,$3,'Persona ficticia','ficticio@example.invalid','ACCESO','TODOS_MIS_DATOS','Petición ficticia para retención.','EN_REVISION',$4,$5,NULL),($2,$2::uuid::text,$3,'Persona ficticia','ficticio@example.invalid','ACCESO','TODOS_MIS_DATOS','Expediente ficticio ya cerrado.','COMPLETADA',$4,$5,$6)`,
    [
      caseId,
      closedId,
      player,
      new Date(+now - 60 * day),
      new Date(+now - 40 * day),
      new Date(+now - day),
    ],
  );
  await operator.query(
    `INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado) VALUES($1,'SISTEMA','Mensaje privado ficticio que debe desaparecer con el expediente.')`,
    [closedId],
  );
  await operator.query(
    `INSERT INTO criterika.desafios_verificacion(id,clase,finalidad,cuenta_id,solicitud_privacidad_id,correo_destino,verificador_hash,creado_en,expira_en) VALUES($1,'TOKEN_ENTRADA_ARCO','ENTRADA_ARCO',$2,$3,'ficticio@example.invalid',$4,$5,$6)`,
    [
      challenge,
      player,
      caseId,
      Buffer.alloc(32, 6),
      new Date(+now - 3 * 3600000),
      new Date(+now - 2 * 3600000),
    ],
  );
  await operator.query(
    `INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,sha256,estado) VALUES($1,$2,'EVIDENCIA_PRIVACIDAD','application/pdf',10,$3,'ACTIVO')`,
    [fileId, 'privacy/' + fileId, Buffer.alloc(32, 6)],
  );
  await operator.query(
    'INSERT INTO criterika.adjuntos_privacidad(solicitud_id,archivo_id,expira_en) VALUES($1,$2,$3)',
    [caseId, fileId, new Date(+now - 1)],
  );
  await operator.query(
    `INSERT INTO criterika.eventos_auditoria(id,actor_tipo,accion,recurso_tipo,recurso_id,request_id,resultado,ocurrido_en,expira_en) VALUES($1,'SISTEMA','UPDATE','cuentas',$2,$3,'CONFIRMADO',$4,$5)`,
    [
      eventId,
      player,
      randomUUID(),
      new Date(+now - 180 * day),
      new Date(+now - day),
    ],
  );
  const objects = new Set(['privacy/' + fileId]);
  const storage = {
    delete: vi.fn(async (key: string) =>
      objects.delete(key) ? ('DELETED' as const) : ('ABSENT' as const),
    ),
  };
  const core = {
    cycle: async () => ({
      registrations: 0,
      challenges: 0,
      sessions: 0,
      responses: 0,
      marks: 0,
      sessionsBlocked: 0,
      skipped: 0,
      partial: false,
      failures: [],
    }),
  };
  const service = new IntegralRetentionService(
    runner,
    core as never,
    repository,
    new PostgresTaskStatusRepository(),
    new FileDeletionService(runner, files, storage),
    { cycle: async () => ({ pending: 0, failures: [] }) },
  );
  expect(await service.cycle(10, () => now)).toMatchObject({
    ips: 1,
    audit: 1,
    arco: 1,
    cases: 1,
    filesDeleted: 1,
    pending: 0,
    failures: [],
  });
  expect(objects.size).toBe(0);
  expect(
    (
      await operator.query(
        'SELECT ip FROM criterika.aceptaciones_legales WHERE id=$1',
        [ip],
      )
    ).rows[0].ip,
  ).toBeNull();
  for (const [table, id] of [
    ['desafios_verificacion', challenge],
    ['solicitudes_privacidad', closedId],
    ['archivos', fileId],
    ['eventos_auditoria', eventId],
  ])
    expect(
      (
        await operator.query(
          'SELECT 1 FROM criterika.' + table + ' WHERE id=$1',
          [id],
        )
      ).rowCount,
    ).toBe(0);
  expect(
    (
      await operator.query(
        "SELECT estado FROM criterika.estados_tareas WHERE nombre='DEPURACION'",
      )
    ).rows[0].estado,
  ).toBe('OK');
});
