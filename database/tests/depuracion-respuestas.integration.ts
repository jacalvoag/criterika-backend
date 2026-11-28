import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { PostgresIdempotencyRetentionRepository } from '../../src/modules/system/repositories/idempotency-retention.repository.js';

const { operator, player, at } = legalPublicationFixture();
const repository = new PostgresIdempotencyRetentionRepository();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const hour = 3_600_000;
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);

async function mark(options: {
  expiresAt: Date;
  response?: boolean;
  route?: string;
}): Promise<string> {
  const id = randomUUID();
  const created = new Date(options.expiresAt.getTime() - 24 * hour);
  await operator.query(
    `INSERT INTO criterika.controles_idempotencia
    (id,ambito_hash,metodo,ruta_normalizada,clave,cuenta_id,huella_solicitud,
     estado,respuesta_cifrada,codigo_http,creado_en,expira_en)
    VALUES ($1,$2,'POST',$3,$4,$5,$6,'CONFIRMADO',$7,201,$8,$9)`,
    [
      id,
      Buffer.alloc(32, 3),
      options.route ?? '/levels/' + randomUUID() + '/attempts',
      randomUUID(),
      player,
      Buffer.alloc(32, 4),
      options.response === false ? null : Buffer.alloc(40, 9),
      created,
      options.expiresAt,
    ],
  );
  return id;
}

const run = (limit = 50, now = at) =>
  maintenance.run({ tipo: 'MANTENIMIENTO', requestId: randomUUID() }, (tx) =>
    repository.pruneExpiredResponses(tx, now, limit),
  );
const state = async (id: string) =>
  (
    await operator.query<{ respuesta_cifrada: Buffer | null }>(
      'SELECT respuesta_cifrada FROM criterika.controles_idempotencia WHERE id=$1',
      [id],
    )
  ).rows[0];

describe('depuración de respuestas idempotentes vencidas', () => {
  it('borra solo la respuesta cifrada y conserva la marca', async () => {
    const id = await mark({ expiresAt: at0(-hour) });
    expect(await run()).toBe(1);
    expect((await state(id))?.respuesta_cifrada).toBeNull();
    const { rows } = await operator.query(
      'SELECT estado, codigo_http FROM criterika.controles_idempotencia WHERE id=$1',
      [id],
    );
    expect(rows[0]).toEqual({ estado: 'CONFIRMADO', codigo_http: 201 });
  });

  it('no toca las respuestas vigentes y respeta la frontera exacta', async () => {
    const live = await mark({ expiresAt: at0(hour) });
    const boundary = await mark({ expiresAt: at });
    expect(await run()).toBe(1);
    expect((await state(live))?.respuesta_cifrada).not.toBeNull();
    expect((await state(boundary))?.respuesta_cifrada).toBeNull();
  });

  it('cubre cualquier ruta, incluida la de registro', async () => {
    await mark({ expiresAt: at0(-hour), route: '/api/v1/auth/registrations' });
    await mark({ expiresAt: at0(-hour) });
    expect(await run()).toBe(2);
  });

  it('es repetible y no cuenta marcas que ya no tienen respuesta', async () => {
    await mark({ expiresAt: at0(-hour) });
    await mark({ expiresAt: at0(-hour), response: false });
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
  });

  it('respeta el tope de lote y vacía el atraso en lotes sucesivos', async () => {
    for (let n = 0; n < 5; n += 1)
      await mark({ expiresAt: at0(-(n + 1) * hour) });
    expect(await run(2)).toBe(2);
    expect(await run(2)).toBe(2);
    expect(await run(2)).toBe(1);
    expect(await run(2)).toBe(0);
  });

  it('rechaza lotes y fechas inválidos', async () => {
    await expect(run(0)).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(run(501)).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(run(10, new Date('x'))).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });
});
