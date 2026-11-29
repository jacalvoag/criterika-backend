import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { seedTaskStates } from './helpers/task-states.fixture.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { PostgresSessionRetentionRepository } from '../../src/modules/system/repositories/session-retention.repository.js';
import { PostgresIdempotencyRetentionRepository } from '../../src/modules/system/repositories/idempotency-retention.repository.js';
import { PostgresTaskStatusRepository } from '../../src/modules/system/repositories/task-status.repository.js';
import { PostgresTemporaryDataPurgeRepository } from '../../src/modules/system/repositories/temporary-data-purge.repository.js';
import { TemporaryDataPurgeService } from '../../src/modules/system/temporary-data-purge.service.js';

const { operator, player, at } = legalPublicationFixture();
const repository = new PostgresTaskStatusRepository();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const day = 86_400_000;
const service = new TemporaryDataPurgeService(
  maintenance,
  new PostgresTemporaryDataPurgeRepository(),
  new PostgresSessionRetentionRepository(),
  new PostgresIdempotencyRetentionRepository(),
  repository,
  {
    registrationGraceMs: 600_000,
    challengeGraceMs: 3_600_000,
    sessionRetentionMs: 30 * day,
    idempotencyMarkRetentionMs: 30 * day,
  },
);
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);

const record = (
  outcome: Parameters<PostgresTaskStatusRepository['record']>[2],
  when = at,
  name: Parameters<PostgresTaskStatusRepository['record']>[1] = 'DEPURACION',
) =>
  maintenance.run({ tipo: 'MANTENIMIENTO', requestId: randomUUID() }, (tx) =>
    repository.record(tx, name, outcome, when),
  );
const row = async (name = 'DEPURACION') =>
  (
    await operator.query(
      `SELECT ultima_ejecucion_en AS ejecucion, ultimo_exito_en AS exito, estado,
              pendientes, codigo_error AS error
       FROM criterika.estados_tareas WHERE nombre = $1`,
      [name],
    )
  ).rows[0];

beforeEach(async () => {
  await seedTaskStates(operator);
});

describe('estado de la tarea DEPURACION', () => {
  it('un éxito parcial deja la tarea PENDIENTE y sin último éxito', async () => {
    await service.cycle(50, () => at);
    expect(await row()).toEqual({
      ejecucion: at,
      exito: null,
      estado: 'PENDIENTE',
      pendientes: 0,
      error: null,
    });
  });

  it('OK registra el último éxito y un PENDIENTE posterior lo conserva', async () => {
    await record({ estado: 'OK', pendientes: 0, codigoError: null });
    await record(
      { estado: 'PENDIENTE', pendientes: 3, codigoError: null },
      at0(day),
    );
    expect(await row()).toEqual({
      ejecucion: at0(day),
      exito: at,
      estado: 'PENDIENTE',
      pendientes: 3,
      error: null,
    });
  });

  it('ERROR guarda el código y se limpia en la siguiente ejecución', async () => {
    await record({
      estado: 'ERROR',
      pendientes: 0,
      codigoError: 'PURGE_SESSIONS_FAILED',
    });
    expect(await row()).toMatchObject({
      estado: 'ERROR',
      error: 'PURGE_SESSIONS_FAILED',
      exito: null,
    });
    await record(
      { estado: 'PENDIENTE', pendientes: 0, codigoError: null },
      at0(day),
    );
    expect(await row()).toMatchObject({ estado: 'PENDIENTE', error: null });
  });

  it('una sesión que una clave vencida referenciaba se elimina en el mismo ciclo y deja su marca', async () => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO criterika.sesiones
       (id,cuenta_id,refresh_hash,creada_en,expira_en)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, player, Buffer.alloc(32, 8), at0(-61 * day), at0(-60 * day)],
    );
    await operator.query(
      `INSERT INTO criterika.controles_idempotencia
       (ambito_hash,metodo,ruta_normalizada,clave,cuenta_id,sesion_id,
        huella_solicitud,estado,creado_en,expira_en)
       VALUES ($1,'POST','/prueba',$2,$3,$4,$5,'CONFIRMADO',$6,$7)`,
      [
        Buffer.alloc(32, 3),
        randomUUID(),
        player,
        id,
        Buffer.alloc(32, 4),
        at0(-60 * day),
        at0(-60 * day + 3_600_000),
      ],
    );
    expect(await service.cycle(50, () => at)).toMatchObject({
      responses: 1,
      sessions: 1,
      sessionsBlocked: 0,
    });
    expect(await row()).toMatchObject({ estado: 'PENDIENTE', pendientes: 0 });
    const marks = await operator.query(
      'SELECT 1 FROM criterika.marcas_idempotencia_vencida',
    );
    expect(marks.rowCount).toBe(1);
  });

  it('solo actualiza la fila indicada', async () => {
    await record({ estado: 'OK', pendientes: 0, codigoError: null });
    expect(await row('INTENTOS')).toMatchObject({
      ejecucion: null,
      estado: 'PENDIENTE',
    });
  });

  it('rechaza una tarea inexistente y resultados incoherentes sin escribir', async () => {
    const ok = { estado: 'OK', pendientes: 0, codigoError: null } as const;
    await expect(record(ok, at, 'OTRA' as never)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
    await expect(
      record({ estado: 'ERROR', pendientes: 0, codigoError: null }),
    ).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(
      record({ estado: 'OK', pendientes: 0, codigoError: 'X' }),
    ).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(
      record({ estado: 'OK', pendientes: -1, codigoError: null }),
    ).rejects.toBeInstanceOf(PersistenceInvariantError);
    expect(await row()).toMatchObject({ ejecucion: null });
  });
});
