import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { seedTaskStates } from './helpers/task-states.fixture.js';
import { PostgresIdempotencyRetentionRepository } from '../../src/modules/system/repositories/idempotency-retention.repository.js';
import { PostgresTaskStatusRepository } from '../../src/modules/system/repositories/task-status.repository.js';
import { PostgresSessionRetentionRepository } from '../../src/modules/system/repositories/session-retention.repository.js';
import { PostgresTemporaryDataPurgeRepository } from '../../src/modules/system/repositories/temporary-data-purge.repository.js';
import { TemporaryDataPurgeService } from '../../src/modules/system/temporary-data-purge.service.js';

const { operator, terms, privacy, player, at } = legalPublicationFixture();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const service = new TemporaryDataPurgeService(
  new TransactionRunner(operator),
  new PostgresTemporaryDataPurgeRepository(),
  new PostgresSessionRetentionRepository(),
  new PostgresIdempotencyRetentionRepository(),
  new PostgresTaskStatusRepository(),
  {
    registrationGraceMs: 10 * 60_000,
    challengeGraceMs: 60 * 60_000,
    sessionRetentionMs: 30 * 86_400_000,
    idempotencyMarkRetentionMs: 30 * 86_400_000,
  },
);
const minute = 60_000;
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);

async function pending(expiresAt: Date): Promise<string> {
  const id = randomUUID();
  const createdAt = new Date(expiresAt.getTime() - 23 * 3_600_000);
  await operator.query(
    `INSERT INTO criterika.registros_pendientes
    (id,correo_normalizado,nombre,apellidos,fecha_nacimiento,contrasena_hash,
     terminos_version_id,aviso_version_id,finalidades_codigos,aceptada_en,
     ip_aceptacion,creado_en,expira_en)
    VALUES ($1,$2,'Nombre ficticio','Prueba','2000-01-01',
      '$argon2id$FICTICIO_NO_AUTENTICABLE',$3,$4,ARRAY['cuenta'],$5,
      '192.0.2.10',$5,$6)`,
    [id, id + '@example.invalid', terms, privacy, createdAt, expiresAt],
  );
  return id;
}

async function recovery(expiresAt: Date): Promise<string> {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.desafios_verificacion
    (id,clase,finalidad,cuenta_id,correo_destino,verificador_hash,creado_en,expira_en)
    VALUES ($1,'ENLACE_RECUPERACION','RECUPERACION',$2,'persona@example.invalid',$3,$4,$5)`,
    [
      id,
      player,
      Buffer.alloc(32, 9),
      new Date(expiresAt.getTime() - 10 * minute),
      expiresAt,
    ],
  );
  return id;
}

const remaining = async (table: string) =>
  (
    await operator.query<{ id: string }>(
      `SELECT id FROM criterika.${table} ORDER BY id`,
    )
  ).rows.map((row) => row.id);

describe('servicio de depuración sobre PostgreSQL', () => {
  beforeEach(() => seedTaskStates(operator));

  it('aplica el margen propio de cada categoría en un mismo ciclo', async () => {
    const oldRegistration = await pending(at0(-11 * minute));
    const youngRegistration = await pending(at0(-9 * minute));
    const oldChallenge = await recovery(at0(-61 * minute));
    const youngChallenge = await recovery(at0(-59 * minute));
    const result = await service.cycle(50, () => at);
    expect(result).toEqual({
      registrations: 1,
      challenges: 1,
      sessions: 0,
      responses: 0,
      marks: 0,
      sessionsBlocked: 0,
      skipped: 0,
      partial: false,
      failures: [],
    });
    expect(await remaining('registros_pendientes')).toEqual([
      youngRegistration,
    ]);
    expect(await remaining('desafios_verificacion')).toEqual([youngChallenge]);
    expect(oldRegistration).not.toBe(youngRegistration);
    expect(oldChallenge).not.toBe(youngChallenge);
  });

  it('un segundo ciclo no encuentra trabajo y es idempotente', async () => {
    await pending(at0(-30 * minute));
    await recovery(at0(-2 * 60 * minute));
    await service.cycle(50, () => at);
    expect(await service.cycle(50, () => at)).toMatchObject({
      registrations: 0,
      challenges: 0,
      partial: false,
    });
  });

  it('vacía un atraso mayor que el lote en varias transacciones', async () => {
    for (let n = 0; n < 7; n += 1) await pending(at0(-(30 + n) * minute));
    const result = await service.cycle(3, () => at);
    expect(result).toMatchObject({ registrations: 7, partial: false });
    expect(await remaining('registros_pendientes')).toEqual([]);
  });
});
