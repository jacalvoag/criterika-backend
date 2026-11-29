import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PostgresIntegralRetentionRepository } from '../../src/modules/system/repositories/integral-retention.repository.js';
import { PostgresFileDeletionRepository } from '../../src/modules/system/repositories/file-deletion.repository.js';
import { ConservationHolds } from '../../src/operations/privacy/conservation-holds.js';
import type { VerifiedAdmin } from '../../src/modules/security/admin-session-verifier.js';
const { operator, player, actor, terms, privacy } = legalPublicationFixture();
const runner = new TransactionRunner(operator),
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
