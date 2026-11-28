import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import {
  IdempotencyStore,
  type IdempotencyIdentity,
} from '../../src/database/idempotency-store.js';

const { operator, player, at } = legalPublicationFixture();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const store = new IdempotencyStore(Buffer.alloc(32, 11), Buffer.alloc(32, 22));
const day = 86_400_000;
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);

async function session(): Promise<string> {
  const id = randomUUID();
  await operator.query(
    `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, player, Buffer.alloc(32, 7), at0(-day), at0(30 * day)],
  );
  return id;
}

const withClient = <T>(work: Parameters<TransactionRunner['run']>[1]) =>
  maintenance.run(
    { tipo: 'MANTENIMIENTO', requestId: randomUUID(), motivo: 'Prueba' },
    work,
  ) as Promise<T>;

/** A counted effect stands for a purchase, a reward or an attempt. */
async function run(
  identity: IdempotencyIdentity,
  body: unknown,
  now: Date,
  effect: { count: number },
) {
  return withClient<string>(async (client) => {
    const claim = await store.claim(client, identity, body, now);
    if (claim.kind !== 'NEW') return claim.kind;
    effect.count += 1;
    await store.confirm(client, claim.id, 201, { efecto: effect.count });
    return 'NEW';
  });
}

const rows = async () =>
  (
    await operator.query<{ respuesta_cifrada: Buffer | null; estado: string }>(
      'SELECT respuesta_cifrada, estado FROM criterika.controles_idempotencia',
    )
  ).rows;

describe('claves de idempotencia autenticadas vencidas', () => {
  let identity: IdempotencyIdentity;
  beforeEach(async () => {
    identity = {
      cuentaId: player,
      sesionId: await session(),
      metodo: 'POST',
      ruta: '/levels/' + randomUUID() + '/attempts',
      clave: randomUUID(),
    };
  });

  it('una clave vencida se rechaza y el efecto no se repite', async () => {
    const effect = { count: 0 };
    expect(await run(identity, {}, at, effect)).toBe('NEW');
    expect(await run(identity, {}, at0(day), effect)).toBe('EXPIRED');
    expect(await run(identity, {}, at0(3 * day), effect)).toBe('EXPIRED');
    expect(effect.count).toBe(1);
  });

  it('la frontera exacta de 24 horas ya está vencida y un instante antes repite la respuesta', async () => {
    const effect = { count: 0 };
    await run(identity, {}, at, effect);
    expect(await run(identity, {}, at0(day - 1), effect)).toBe('REPLAY');
    expect(await run(identity, {}, at0(day), effect)).toBe('EXPIRED');
    expect(effect.count).toBe(1);
  });

  it('conserva la marca y elimina la respuesta cifrada al rechazar', async () => {
    await run(identity, {}, at, { count: 0 });
    expect((await rows())[0]?.respuesta_cifrada).not.toBeNull();
    await run(identity, {}, at0(day), { count: 0 });
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ estado: 'CONFIRMADO' });
    expect(stored[0]?.respuesta_cifrada).toBeNull();
  });

  it('una marca vencida que nunca se confirmó también se rechaza', async () => {
    await withClient((client) => store.claim(client, identity, {}, at));
    expect(await run(identity, {}, at0(day), { count: 0 })).toBe('EXPIRED');
  });

  it('un cuerpo distinto con la clave vencida es una reutilización indebida', async () => {
    await run(identity, { a: 1 }, at, { count: 0 });
    expect(await run(identity, { a: 2 }, at0(day), { count: 0 })).toBe(
      'MISMATCH',
    );
  });

  it('una clave nueva sí inicia una operación nueva y no afecta a la anterior', async () => {
    const effect = { count: 0 };
    await run(identity, {}, at, effect);
    const fresh = { ...identity, clave: randomUUID() };
    expect(await run(fresh, {}, at0(day), effect)).toBe('NEW');
    expect(await run(identity, {}, at0(day), effect)).toBe('EXPIRED');
    expect(effect.count).toBe(2);
  });

  it('el rechazo no cruza sesión, recurso ni jugador', async () => {
    const effect = { count: 0 };
    await run(identity, {}, at, effect);
    const otherSession = { ...identity, sesionId: await session() };
    const otherResource = {
      ...identity,
      ruta: '/levels/' + randomUUID() + '/attempts',
    };
    expect(await run(otherSession, {}, at0(day), effect)).toBe('NEW');
    expect(await run(otherResource, {}, at0(day), effect)).toBe('NEW');
  });
});
