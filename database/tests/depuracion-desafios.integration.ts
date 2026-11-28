import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { PostgresTemporaryDataPurgeRepository } from '../../src/modules/system/repositories/temporary-data-purge.repository.js';

const { operator, player, at } = legalPublicationFixture();
const repository = new PostgresTemporaryDataPurgeRepository();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const admin = '00000000-0000-4000-8000-000000000001';
const hour = 3_600_000;
const cutoff = new Date(at.getTime() - hour);

type Challenge = {
  purpose: 'LOGIN_ADMIN' | 'RECUPERACION' | 'REGISTRO' | 'ENTRADA_ARCO';
  expiresAt: Date;
  usedAt?: Date;
  parent?: string;
};

async function challenge(options: Challenge): Promise<string> {
  const id = randomUUID();
  const createdAt = new Date(options.expiresAt.getTime() - 10 * 60_000);
  const kind =
    options.purpose === 'RECUPERACION' ? 'ENLACE_RECUPERACION' : 'CODIGO';
  await operator.query(
    `INSERT INTO criterika.desafios_verificacion
    (id,clase,finalidad,cuenta_id,correo_destino,verificador_hash,creado_en,
     expira_en,usado_en,desafio_padre_id)
    VALUES ($1,$2,$3,$4,'persona@example.invalid',$5,$6,$7,$8,$9)`,
    [
      id,
      kind,
      options.purpose,
      options.purpose === 'LOGIN_ADMIN' ? admin : player,
      Buffer.alloc(32, 7),
      createdAt,
      options.expiresAt,
      options.usedAt ?? null,
      options.parent ?? null,
    ],
  );
  return id;
}

const run = (limit = 50, when = cutoff) =>
  maintenance.run({ tipo: 'MANTENIMIENTO', requestId: randomUUID() }, (tx) =>
    repository.purgeInvalidatedChallenges(tx, when, limit),
  );
const ids = async () =>
  (
    await operator.query<{ id: string }>(
      'SELECT id FROM criterika.desafios_verificacion ORDER BY id',
    )
  ).rows.map((r) => r.id);

describe('depuración de desafíos invalidados', () => {
  it('elimina vencidos y usados de acceso administrativo y recuperación', async () => {
    await challenge({
      purpose: 'LOGIN_ADMIN',
      expiresAt: new Date(at.getTime() - 3 * hour),
    });
    await challenge({
      purpose: 'RECUPERACION',
      expiresAt: new Date(at.getTime() + hour),
      usedAt: new Date(at.getTime() - 2 * hour),
    });
    expect(await run()).toBe(2);
    expect(await ids()).toEqual([]);
  });

  it('conserva los desafíos vigentes y los usados dentro del margen', async () => {
    const live = await challenge({
      purpose: 'LOGIN_ADMIN',
      expiresAt: new Date(at.getTime() + hour),
    });
    const recent = await challenge({
      purpose: 'RECUPERACION',
      expiresAt: new Date(at.getTime() + hour),
      usedAt: new Date(at.getTime() - 30 * 60_000),
    });
    const lapsedWithinMargin = await challenge({
      purpose: 'RECUPERACION',
      expiresAt: new Date(at.getTime() - 30 * 60_000),
    });
    expect(await run()).toBe(0);
    expect((await ids()).sort()).toEqual(
      [live, recent, lapsedWithinMargin].sort(),
    );
  });

  it('no toca desafíos de privacidad', async () => {
    const old = new Date(at.getTime() - 5 * hour);
    const privacy = await challenge({
      purpose: 'ENTRADA_ARCO',
      expiresAt: old,
    });
    expect(await run()).toBe(0);
    expect(await ids()).toEqual([privacy]);
  });

  it('procesa por lotes acotados', async () => {
    for (let n = 0; n < 5; n += 1)
      await challenge({
        purpose: 'RECUPERACION',
        expiresAt: new Date(at.getTime() - (2 + n) * hour),
      });
    expect(await run(2)).toBe(2);
    expect(await run(2)).toBe(2);
    expect(await run(2)).toBe(1);
    expect(await ids()).toEqual([]);
  });

  it('rechaza límites inválidos sin tocar datos', async () => {
    await challenge({
      purpose: 'LOGIN_ADMIN',
      expiresAt: new Date(at.getTime() - 3 * hour),
    });
    for (const bad of [0, -1, 1.5, 501])
      await expect(run(bad)).rejects.toBeInstanceOf(PersistenceInvariantError);
    expect(await ids()).toHaveLength(1);
  });

  it('elimina primero las hojas y conserva el padre hasta la siguiente ejecución', async () => {
    const lapsed = new Date(at.getTime() - 3 * hour);
    const parent = await challenge({
      purpose: 'LOGIN_ADMIN',
      expiresAt: lapsed,
    });
    const child = await challenge({
      purpose: 'LOGIN_ADMIN',
      expiresAt: lapsed,
      parent,
    });
    expect(await run()).toBe(1);
    expect(await ids()).toEqual([parent]);
    expect(child).not.toBe(parent);
    expect(await run()).toBe(1);
    expect(await ids()).toEqual([]);
  });

  it('omite sin esperar una fila bloqueada por otra transacción', async () => {
    const lapsed = new Date(at.getTime() - 3 * hour);
    const held = await challenge({ purpose: 'LOGIN_ADMIN', expiresAt: lapsed });
    const free = await challenge({
      purpose: 'RECUPERACION',
      expiresAt: lapsed,
    });
    const holder = await operator.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT id FROM criterika.desafios_verificacion WHERE id=$1 FOR UPDATE',
        [held],
      );
      expect(await run()).toBe(1);
      expect(await ids()).toEqual([held]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(free).not.toBe(held);
    expect(await run()).toBe(1);
  });

  it('dos depuraciones simultáneas no duplican ni fallan', async () => {
    for (let n = 0; n < 8; n += 1)
      await challenge({
        purpose: n % 2 ? 'LOGIN_ADMIN' : 'RECUPERACION',
        expiresAt: new Date(at.getTime() - (2 + n) * hour),
      });
    const [a, b] = await Promise.all([run(20), run(20)]);
    expect(a + b).toBe(8);
    expect(await ids()).toEqual([]);
  });

  it('revierte el lote si la transacción falla', async () => {
    await challenge({
      purpose: 'LOGIN_ADMIN',
      expiresAt: new Date(at.getTime() - 3 * hour),
    });
    await expect(
      maintenance.run(
        { tipo: 'MANTENIMIENTO', requestId: randomUUID() },
        async (tx) => {
          await repository.purgeInvalidatedChallenges(tx, cutoff, 10);
          throw new Error('fallo posterior simulado');
        },
      ),
    ).rejects.toThrow('fallo posterior simulado');
    expect(await ids()).toHaveLength(1);
  });
});
