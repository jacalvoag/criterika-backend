import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PrivacyCases } from '../../src/operations/privacy/privacy-cases.js';
import { PersonalExport } from '../../src/operations/privacy/personal-export.js';
import type { VerifiedAdmin } from '../../src/modules/security/admin-session-verifier.js';
const { operator } = legalPublicationFixture();
it('el conjunto no vacío de historial y economía cumple PersonalDataExport sin alterar terceros', async () => {
  const tables = (
    await operator.query(
      "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
    )
  ).rows.map(
    (r) => 'criterika."' + String(r.tablename).replaceAll('"', '""') + '"',
  );
  await operator.query('TRUNCATE ' + tables.join(',') + ' CASCADE');
  await operator.query(
    readFileSync('database/fixtures/01_flujo_jugable.sql', 'utf8'),
  );
  await operator.query(
    `INSERT INTO criterika.actividades_intento(intento_id,revision_id,actividad_id,posicion_inicial,estado) SELECT i.id,i.revision_id,a.actividad_id,a.posicion,'SUPERADA' FROM criterika.intentos_nivel i JOIN criterika.actividades_revision a ON a.revision_id=i.revision_id WHERE i.id='00000000-0000-4000-8000-000000008000'`,
  );
  await operator.query(
    `INSERT INTO criterika.ejecuciones_actividad(actividad_intento_id,intento_id,numero,estado,errores,iniciada_en,finalizada_en) SELECT ai.id,ai.intento_id,1,'SUPERADA',0,i.iniciado_en,i.finalizado_en FROM criterika.actividades_intento ai JOIN criterika.intentos_nivel i ON i.id=ai.intento_id WHERE i.id='00000000-0000-4000-8000-000000008000'`,
  );
  await operator.query(
    `INSERT INTO criterika.interacciones_evaluadas(ejecucion_id,clave_intencion,huella_solicitud,respuesta,evaluacion,registrada_en) SELECT e.id,$1,$2,$3,$4,e.iniciada_en FROM criterika.ejecuciones_actividad e JOIN criterika.actividades_intento ai ON ai.id=e.actividad_intento_id JOIN criterika.actividades_revision ar ON ar.actividad_id=ai.actividad_id AND ar.revision_id=ai.revision_id WHERE e.intento_id='00000000-0000-4000-8000-000000008000' AND ar.tipo='MEMORAMA' LIMIT 1`,
    [
      randomUUID(),
      Buffer.alloc(32, 6),
      JSON.stringify({
        tipo: 'MEMORAMA',
        tarjetasIds: [randomUUID(), randomUUID()],
      }),
      JSON.stringify({
        retroalimentacion: { tipo: 'MEMORAMA', correcta: true },
      }),
    ],
  );
  const actor = '00000000-0000-4000-8000-000000000001',
    player = '00000000-0000-4000-8000-000000000011',
    sid = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en,identidad_confirmada_en) VALUES($1,$2,$3,now()-interval '1 second',now()+interval '1 hour',now()-interval '1 second')`,
    [sid, actor, Buffer.alloc(32, 9)],
  );
  const admin: VerifiedAdmin = {
    accountId: actor,
    sessionId: sid,
    actor: { tipo: 'ADMINISTRADOR', actorId: actor },
    identityConfirmedAt: new Date(),
    permissions: ['ADMIN_PRIVACY'],
  };
  const runner = new TransactionRunner(operator),
    cases = new PrivacyCases(runner);
  const request = await cases.receive(admin, {
    accountId: player,
    type: 'ACCESO',
    description:
      'Acceso ficticio al historial completo para verificar contrato.',
  });
  await cases.verifyIdentity(
    admin,
    request.id,
    'Identidad ficticia acreditada de forma presencial y proporcionada.',
  );
  await cases.resolve(
    admin,
    request.id,
    'Acceso procedente a los datos propios, sin datos de terceros.',
    true,
  );
  const data = await new PersonalExport(runner, { read: vi.fn() }).ofCase(
    admin,
    request.id,
  );
  expect((data.intentos as unknown[]).length).toBeGreaterThan(0);
  expect((data.movimientosGemas as unknown[]).length).toBeGreaterThan(0);
  expect((data.respuestas as { correcta: boolean }[])[0]?.correcta).toBe(true);
  execFileSync('python3', ['database/tests/validate-export.py'], {
    input: JSON.stringify(data),
    encoding: 'utf8',
  });
  expect(
    (await operator.query('SELECT count(*) FROM criterika.cuentas')).rows[0]
      .count,
  ).toBe('6');
});
