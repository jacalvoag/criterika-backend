import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { PostgresTemporaryDataPurgeRepository } from '../../src/modules/system/repositories/temporary-data-purge.repository.js';

const { operator, terms, privacy, at } = legalPublicationFixture();
const repository = new PostgresTemporaryDataPurgeRepository();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const hour = 3_600_000;
const cutoff = new Date(at.getTime() - hour);

async function pending(options: {
  expiresAt: Date;
  challenges?: number;
  completedAccount?: string;
}): Promise<string> {
  const id = randomUUID();
  const createdAt = new Date(options.expiresAt.getTime() - 23 * hour);
  await operator.query(
    `INSERT INTO criterika.registros_pendientes
    (id,correo_normalizado,nombre,apellidos,fecha_nacimiento,contrasena_hash,
     terminos_version_id,aviso_version_id,finalidades_codigos,aceptada_en,
     ip_aceptacion,creado_en,expira_en,cuenta_creada_id)
    VALUES ($1,$2,'Nombre ficticio','Prueba','2000-01-01',
      '$argon2id$FICTICIO_NO_AUTENTICABLE',$3,$4,ARRAY['cuenta'],$5,
      '192.0.2.10',$5,$6,$7)`,
    [
      id,
      id + '@example.invalid',
      terms,
      privacy,
      createdAt,
      options.expiresAt,
      options.completedAccount ?? null,
    ],
  );
  for (let n = 0; n < (options.challenges ?? 1); n += 1)
    await operator.query(
      `INSERT INTO criterika.desafios_verificacion
      (id,clase,finalidad,registro_id,correo_destino,verificador_hash,creado_en,expira_en)
      VALUES ($1,'CODIGO','REGISTRO',$2,$3,$4,$5,$6)`,
      [
        randomUUID(),
        id,
        id + '@example.invalid',
        Buffer.alloc(32, n + 1),
        createdAt,
        new Date(createdAt.getTime() + 10 * 60_000),
      ],
    );
  return id;
}

const run = (limit = 50, when = cutoff) =>
  maintenance.run({ tipo: 'MANTENIMIENTO', requestId: randomUUID() }, (tx) =>
    repository.purgeExpiredRegistrations(tx, when, limit),
  );
const ids = async (table: string) =>
  (
    await operator.query<{ id: string }>(
      `SELECT id FROM criterika.${table} ORDER BY id`,
    )
  ).rows.map((r) => r.id);

describe('depuración de registros pendientes vencidos', () => {
  it('elimina registros vencidos con sus desafíos y conserva los vigentes', async () => {
    const old = await pending({
      expiresAt: new Date(at.getTime() - 2 * hour),
      challenges: 2,
    });
    const live = await pending({
      expiresAt: new Date(at.getTime() + 2 * hour),
      challenges: 2,
    });
    expect(await run()).toEqual({
      registrations: 1,
      challenges: 2,
      skipped: 0,
    });
    expect(await ids('registros_pendientes')).toEqual([live]);
    const remaining = await operator.query<{ registro_id: string }>(
      'SELECT registro_id FROM criterika.desafios_verificacion',
    );
    expect(remaining.rows).toHaveLength(2);
    expect(remaining.rows.every((r) => r.registro_id === live)).toBe(true);
    expect(old).not.toBe(live);
  });

  it('respeta el margen: un registro vencido dentro del margen no se elimina', async () => {
    await pending({ expiresAt: new Date(at.getTime() - 30 * 60_000) });
    expect(await run()).toEqual({
      registrations: 0,
      challenges: 0,
      skipped: 0,
    });
    expect(await ids('registros_pendientes')).toHaveLength(1);
  });

  it('elimina también un registro ya confirmado sin tocar la cuenta creada', async () => {
    const account = '00000000-0000-4000-8000-000000000010';
    await pending({
      expiresAt: new Date(at.getTime() - 2 * hour),
      completedAccount: account,
    });
    expect((await run()).registrations).toBe(1);
    expect(await ids('registros_pendientes')).toEqual([]);
    const accounts = await operator.query(
      'SELECT 1 FROM criterika.cuentas WHERE id=$1',
      [account],
    );
    expect(accounts.rowCount).toBe(1);
  });

  it('procesa por lotes acotados y continúa en la siguiente ejecución', async () => {
    for (let n = 0; n < 5; n += 1)
      await pending({ expiresAt: new Date(at.getTime() - (2 + n) * hour) });
    expect((await run(2)).registrations).toBe(2);
    expect(await ids('registros_pendientes')).toHaveLength(3);
    expect((await run(2)).registrations).toBe(2);
    expect((await run(2)).registrations).toBe(1);
    expect(await ids('registros_pendientes')).toHaveLength(0);
  });

  it('rechaza límites inválidos sin tocar datos', async () => {
    await pending({ expiresAt: new Date(at.getTime() - 2 * hour) });
    for (const bad of [0, -1, 1.5, 501])
      await expect(run(bad)).rejects.toBeInstanceOf(PersistenceInvariantError);
    expect(await ids('registros_pendientes')).toHaveLength(1);
  });

  it('omite sin esperar un registro cuyo bloqueo tiene otro proceso', async () => {
    const held = await pending({
      expiresAt: new Date(at.getTime() - 2 * hour),
    });
    const free = await pending({
      expiresAt: new Date(at.getTime() - 3 * hour),
    });
    const holder = await operator.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('criterika:registration-mail:' || $1::text,0))",
        [held],
      );
      expect(await run()).toEqual({
        registrations: 1,
        challenges: 1,
        skipped: 1,
      });
      expect(await ids('registros_pendientes')).toEqual([held]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(free).not.toBe(held);
    expect((await run()).registrations).toBe(1);
    expect(await ids('registros_pendientes')).toEqual([]);
  });

  it('omite un registro con la fila bloqueada por una transacción abierta', async () => {
    const held = await pending({
      expiresAt: new Date(at.getTime() - 2 * hour),
    });
    const holder = await operator.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT id FROM criterika.registros_pendientes WHERE id=$1 FOR UPDATE',
        [held],
      );
      expect(await run()).toEqual({
        registrations: 0,
        challenges: 0,
        skipped: 0,
      });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await ids('registros_pendientes')).toEqual([held]);
  });

  it('dos depuraciones simultáneas no duplican ni fallan', async () => {
    for (let n = 0; n < 8; n += 1)
      await pending({ expiresAt: new Date(at.getTime() - (2 + n) * hour) });
    const [a, b] = await Promise.all([run(20), run(20)]);
    expect(a.registrations + b.registrations).toBe(8);
    expect(await ids('registros_pendientes')).toEqual([]);
    expect(await ids('desafios_verificacion')).toEqual([]);
  });

  it('revierte todo el lote si la transacción falla', async () => {
    await pending({ expiresAt: new Date(at.getTime() - 2 * hour) });
    await expect(
      maintenance.run(
        { tipo: 'MANTENIMIENTO', requestId: randomUUID() },
        async (tx) => {
          await repository.purgeExpiredRegistrations(tx, cutoff, 10);
          throw new Error('fallo posterior simulado');
        },
      ),
    ).rejects.toThrow('fallo posterior simulado');
    expect(await ids('registros_pendientes')).toHaveLength(1);
    expect(await ids('desafios_verificacion')).toHaveLength(1);
  });

  it('libera desafíos encadenados antes de borrarlos', async () => {
    const registration = await pending({
      expiresAt: new Date(at.getTime() - 2 * hour),
      challenges: 2,
    });
    const rows = await operator.query<{ id: string }>(
      'SELECT id FROM criterika.desafios_verificacion WHERE registro_id=$1 ORDER BY id',
      [registration],
    );
    await operator.query(
      'UPDATE criterika.desafios_verificacion SET desafio_padre_id=$1 WHERE id=$2',
      [rows.rows[0].id, rows.rows[1].id],
    );
    expect(await run()).toEqual({
      registrations: 1,
      challenges: 2,
      skipped: 0,
    });
    expect(await ids('desafios_verificacion')).toEqual([]);
  });
});
