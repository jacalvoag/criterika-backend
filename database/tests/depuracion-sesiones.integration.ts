import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { PostgresSessionAccessRepository } from '../../src/modules/security/repositories/session-access.repository.js';
import { PostgresSessionRetentionRepository } from '../../src/modules/system/repositories/session-retention.repository.js';

const { operator, player, at } = legalPublicationFixture();
const repository = new PostgresSessionRetentionRepository();
const access = new PostgresSessionAccessRepository();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const day = 86_400_000;
const cutoff = new Date(at.getTime() - 30 * day);
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);

async function session(options: {
  expiresAt: Date;
  revokedAt?: Date;
  refresh?: number;
}): Promise<string> {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones
    (id,cuenta_id,refresh_hash,refresh_anterior_hash,creada_en,expira_en,revocada_en)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      id,
      player,
      Buffer.alloc(32, options.refresh ?? 1),
      Buffer.alloc(32, (options.refresh ?? 1) + 100),
      new Date(options.expiresAt.getTime() - 8 * 3_600_000),
      options.expiresAt,
      options.revokedAt ?? null,
    ],
  );
  return id;
}

async function mark(sessionId: string): Promise<void> {
  await operator.query(
    `INSERT INTO criterika.controles_idempotencia
    (ambito_hash,metodo,ruta_normalizada,clave,cuenta_id,sesion_id,
     huella_solicitud,estado,creado_en,expira_en)
    VALUES ($1,'POST','/prueba',$2,$3,$4,$5,'CONFIRMADO',$6,$7)`,
    [
      Buffer.alloc(32, 3),
      randomUUID(),
      player,
      sessionId,
      Buffer.alloc(32, 4),
      at0(-40 * day),
      at0(-40 * day + 3_600_000),
    ],
  );
}

const run = (limit = 50, when = cutoff) =>
  maintenance.run({ tipo: 'MANTENIMIENTO', requestId: randomUUID() }, (tx) =>
    repository.purgeInactiveSessions(tx, when, limit),
  );
const blocked = (when = cutoff) =>
  maintenance.run({ tipo: 'MANTENIMIENTO', requestId: randomUUID() }, (tx) =>
    repository.countBlockedByIdempotency(tx, when),
  );
const ids = async () =>
  (
    await operator.query<{ id: string }>(
      'SELECT id FROM criterika.sesiones ORDER BY id',
    )
  ).rows.map((row) => row.id);

describe('depuración de sesiones inactivas', () => {
  it('elimina vencidas y revocadas pasado el plazo', async () => {
    await session({ expiresAt: at0(-31 * day) });
    await session({ expiresAt: at0(10 * day), revokedAt: at0(-31 * day) });
    expect(await run()).toBe(2);
    expect(await ids()).toEqual([]);
  });

  it('conserva activas y las inactivas dentro del plazo', async () => {
    const active = await session({ expiresAt: at0(2 * day) });
    const recent = await session({ expiresAt: at0(-29 * day) });
    const recentlyRevoked = await session({
      expiresAt: at0(10 * day),
      revokedAt: at0(-1 * day),
    });
    expect(await run()).toBe(0);
    expect((await ids()).sort()).toEqual(
      [active, recent, recentlyRevoked].sort(),
    );
  });

  it('el plazo parte de la primera fecha entre vencimiento y revocación', async () => {
    await session({ expiresAt: at0(-40 * day), revokedAt: at0(-1 * day) });
    expect(await run()).toBe(1);
  });

  it('respeta la frontera exacta del plazo', async () => {
    const onTime = await session({ expiresAt: cutoff });
    const late = await session({ expiresAt: new Date(cutoff.getTime() + 1) });
    expect(await run()).toBe(1);
    expect(await ids()).toEqual([late]);
    expect(onTime).not.toBe(late);
  });

  it('no borra una sesión referenciada por idempotencia y la informa', async () => {
    const referenced = await session({ expiresAt: at0(-60 * day), refresh: 5 });
    await mark(referenced);
    const free = await session({ expiresAt: at0(-60 * day), refresh: 6 });
    expect(await blocked()).toBe(1);
    expect(await run()).toBe(1);
    expect(await ids()).toEqual([referenced]);
    expect(free).not.toBe(referenced);
    expect(await run()).toBe(0);
    expect(await blocked()).toBe(1);
  });

  it('una sesión ausente no puede reactivarse ni encontrarse por su verificador', async () => {
    const id = await session({ expiresAt: at0(-40 * day), refresh: 9 });
    await run();
    const read = await maintenance.run(
      { tipo: 'MANTENIMIENTO', requestId: randomUUID() },
      async (tx) => ({
        candidate: await access.findRefreshCandidate(tx, Buffer.alloc(32, 9)),
        previous: await access.findRefreshCandidate(tx, Buffer.alloc(32, 109)),
        active: await access.findActive(tx, player, id, 'JUGADOR', at),
      }),
    );
    expect(read).toEqual({ candidate: null, previous: null, active: null });
  });

  it('respeta el tope de lote y vacía el atraso en lotes sucesivos', async () => {
    for (let n = 0; n < 5; n += 1)
      await session({ expiresAt: at0(-(31 + n) * day), refresh: 20 + n });
    expect(await run(2)).toBe(2);
    expect(await run(2)).toBe(2);
    expect(await run(2)).toBe(1);
    expect(await run(2)).toBe(0);
  });

  it('no elimina sesiones bloqueadas por otra transacción', async () => {
    const id = await session({ expiresAt: at0(-40 * day), refresh: 40 });
    const holder = await operator.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT 1 FROM criterika.sesiones WHERE id=$1 FOR UPDATE',
        [id],
      );
      expect(await run()).toBe(0);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await run()).toBe(1);
  });

  it('rechaza lotes y fechas inválidos', async () => {
    await expect(run(0)).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(run(501)).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(run(10, new Date('x'))).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });
});
