import { randomUUID } from 'node:crypto';
import { AdminSessionVerifier } from '../../src/modules/security/admin-session-verifier.js';
import { AdminSessionsService } from '../../src/modules/security/admin-sessions.service.js';
import { MaintenanceQueryService } from '../../src/modules/system/maintenance-query.service.js';
import { PostgresMaintenanceReadRepository } from '../../src/modules/system/repositories/maintenance-read.repository.js';
import { authHarness } from './helpers/auth-harness.js';
import { seedTaskStates } from './helpers/task-states.fixture.js';

const h = authHarness();
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const sessions = new AdminSessionsService(h.sessionRepo, h.signer);
const real = new PostgresMaintenanceReadRepository();
const verifier = new AdminSessionVerifier(
  {
    publicKey: h.signer.publicKey,
    issuer: 'criterika-api',
    audience: 'criterika-admin',
    keyId: 'player-v1',
  },
  h.runner,
  h.access,
);
const rejected = {
  kind: 'rejected',
  code: 'AUTHENTICATION_REQUIRED',
} as const;

async function admin() {
  const issued = await h.runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) => sessions.issueForAdmin(tx, ADMIN_ID, new Date()),
  );
  const result = await verifier.verify(`Bearer ${issued.accessToken}`);
  if (!result.ok) throw new Error('sin sesión de administrador');
  return { issued, admin: result.admin };
}
/** Service with the real repository, counting how many times it is read. */
function instrumented(clock?: () => Date) {
  const calls: string[] = [];
  const service = new MaintenanceQueryService({
    runner: h.runner,
    sessions: h.access,
    maintenance: {
      get: (tx) => {
        calls.push('get');
        return real.get(tx);
      },
    },
    clock,
  });
  return { service, calls };
}
const snapshot = async () =>
  (
    await h.operator.query(
      'SELECT * FROM criterika.estados_tareas ORDER BY nombre',
    )
  ).rows;
const auditCount = async () =>
  (
    await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
    )
  ).rows[0].n as number;

beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
  await seedTaskStates(h.operator);
});
afterAll(() => h.close());

describe('estado de mantenimiento con PostgreSQL', () => {
  it('devuelve las cinco tareas en orden con lo persistido y sanea códigos', async () => {
    const { admin: a } = await admin();
    await h.asOperator([
      [
        `UPDATE criterika.estados_tareas SET estado='OK',
           ultima_ejecucion_en='2026-11-28T10:00:00.5Z',ultimo_exito_en='2026-11-28T10:00:00.5Z'
         WHERE nombre='DEPURACION'`,
      ],
      [
        `UPDATE criterika.estados_tareas SET estado='ERROR',pendientes=4,
           ultima_ejecucion_en='2026-11-28T11:00:00Z',codigo_error='SMTP_UNAVAILABLE'
         WHERE nombre='INACTIVIDAD'`,
      ],
      [
        `UPDATE criterika.estados_tareas SET estado='ERROR',pendientes=1,
           ultima_ejecucion_en='2026-11-28T11:30:00Z',codigo_error='SELECT * FROM cuentas'
         WHERE nombre='ELIMINACIONES'`,
      ],
    ]);
    const { service } = instrumented();
    const r = await service.get(a, randomUUID());
    if (r.kind !== 'status') throw new Error('status');
    expect(r.status.tareas.map((t) => t.nombre)).toEqual([
      'INTENTOS',
      'DEPURACION',
      'INCONSISTENCIAS',
      'INACTIVIDAD',
      'ELIMINACIONES',
    ]);
    const by = Object.fromEntries(r.status.tareas.map((t) => [t.nombre, t]));
    expect(by.INTENTOS).toEqual({
      nombre: 'INTENTOS',
      ultimaEjecucionEn: null,
      ultimoExitoEn: null,
      estado: 'PENDIENTE',
      pendientes: 0,
      codigoError: null,
    });
    expect(by.DEPURACION).toMatchObject({
      estado: 'OK',
      ultimaEjecucionEn: '2026-11-28T10:00:00.500Z',
      ultimoExitoEn: '2026-11-28T10:00:00.500Z',
    });
    expect(by.INACTIVIDAD).toMatchObject({
      estado: 'ERROR',
      pendientes: 4,
      ultimoExitoEn: null,
      codigoError: 'SMTP_UNAVAILABLE',
    });
    expect(by.ELIMINACIONES.codigoError).toBe('TASK_FAILED');
    for (const t of r.status.tareas)
      expect(Object.keys(t).sort()).toEqual(
        [
          'codigoError',
          'estado',
          'nombre',
          'pendientes',
          'ultimaEjecucionEn',
          'ultimoExitoEn',
        ].sort(),
      );
  });

  it('catálogo incompleto: falla sin completar filas ni marcar OK', async () => {
    const { admin: a } = await admin();
    await h.asOperator([
      ["DELETE FROM criterika.estados_tareas WHERE nombre='INACTIVIDAD'"],
    ]);
    const before = await snapshot();
    expect(before).toHaveLength(4);
    const { service } = instrumented();
    await expect(service.get(a, randomUUID())).rejects.toThrow('catálogo');
    expect(await snapshot()).toEqual(before);
  });

  it('sesión revocada o cuenta inhabilitada antes de leer: rechazo sin leer estados', async () => {
    const first = await admin();
    const { service, calls } = instrumented();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [first.issued.sessionId],
      ],
    ]);
    expect(await service.get(first.admin, randomUUID())).toEqual(rejected);
    const second = await admin();
    await h.operator.query(
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [ADMIN_ID],
    );
    expect(await service.get(second.admin, randomUUID())).toEqual(rejected);
    expect(calls).toEqual([]);
  });

  it('revocación durante la espera del bloqueo de cuenta: se revalida', async () => {
    const { admin: a, issued } = await admin();
    const { service, calls } = instrumented();
    const blocker = await h.operator.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
      );
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR NO KEY UPDATE',
        [ADMIN_ID],
      );
      const pending = service.get(a, randomUUID());
      await waitForLock();
      await blocker.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [issued.sessionId],
      );
      await blocker.query('COMMIT');
      expect(await pending).toEqual(rejected);
      expect(calls).toEqual([]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  it('vencimiento durante la espera del bloqueo: el reloj se lee después', async () => {
    const { admin: a, issued } = await admin();
    let current = new Date();
    const { service, calls } = instrumented(() => current);
    const blocker = await h.operator.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
      );
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR NO KEY UPDATE',
        [ADMIN_ID],
      );
      const pending = service.get(a, randomUUID());
      await waitForLock();
      // Sin revocar ni modificar la sesión: solo avanza el reloj.
      current = new Date(issued.sessionExpiresAt.getTime() + 1000);
      await blocker.query('COMMIT');
      expect(await pending).toEqual(rejected);
      expect(calls).toEqual([]);
      const row = await h.operator.query(
        'SELECT revocada_en FROM criterika.sesiones WHERE id=$1',
        [issued.sessionId],
      );
      expect(row.rows[0].revocada_en).toBeNull();
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  it('leer no cambia estados ni añade auditoría y usa una sola lectura', async () => {
    const { admin: a } = await admin();
    const { service, calls } = instrumented();
    const before = await snapshot();
    const audits = await auditCount();
    await service.get(a, randomUUID());
    await service.get(a, randomUUID());
    expect(await snapshot()).toEqual(before);
    expect(await auditCount()).toBe(audits);
    expect(calls).toEqual(['get', 'get']);
  });
});

async function waitForLock() {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await h.operator.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()",
    );
    if (rows[0].n > 0) return;
    if (Date.now() > deadline) throw new Error('sin espera de bloqueo');
    await new Promise((r) => setTimeout(r, 25));
  }
}
