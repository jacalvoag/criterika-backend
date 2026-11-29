import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { CollectionCursorProtection } from './collection-cursor.js';
import { CollectionQueryService } from './collection-query.service.js';
import { CollectionPositionError } from './repositories/collection-read.repository.js';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const player = {
  accountId: ACCOUNT,
  sessionId: 'sesion-1',
  actor: { tipo: 'JUGADOR' as const, actorId: ACCOUNT },
  identityConfirmedAt: null,
} as never;
const C1 = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const card = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    unidadId: '00000000-0000-4000-8000-000000000a01',
    nombre: 'Carta',
    descripcion: 'Descripción',
    obtenida: true,
    imagenBaseMediaId: '00000000-0000-4000-8000-000000000b01',
    etapaActual: 1,
    evoluciones: [1, 2, 3].map((etapa) => ({
      etapa,
      costoGemas: etapa * 100,
      obtenida: etapa === 1,
      disponible: etapa === 2,
      imagenMediaId:
        etapa === 1 ? '00000000-0000-4000-8000-000000000b02' : null,
      habilitada: true,
    })),
    comprable: true,
    ...extra,
  }) as never;

describe('CollectionQueryService', () => {
  const tx = { tag: 'tx' };
  const read = vi.fn();
  const isOwnedActive = vi.fn();
  const listOwned = vi.fn();
  const getOwned = vi.fn();
  const cursors = new CollectionCursorProtection(Buffer.alloc(32, 4));
  const now = new Date('2026-11-28T12:00:00.000Z');
  const service = new CollectionQueryService({
    runner: { read },
    management: { isOwnedActive },
    collection: { listOwned, getOwned },
    cursors,
    clock: () => now,
  });

  beforeEach(() => {
    read.mockReset().mockImplementation((work) => work(tx));
    isOwnedActive.mockReset().mockResolvedValue(true);
    listOwned.mockReset().mockResolvedValue({ items: [], nextPosition: null });
    getOwned.mockReset();
  });

  it('una sola lectura y revalida con el reloj antes de leer', async () => {
    await service.list(player, {});
    expect(read).toHaveBeenCalledTimes(1);
    expect(isOwnedActive).toHaveBeenCalledWith(tx, ACCOUNT, 'sesion-1', now);
    expect(isOwnedActive.mock.invocationCallOrder[0]).toBeLessThan(
      listOwned.mock.invocationCallOrder[0],
    );
    expect(listOwned.mock.calls[0].slice(0, 3)).toEqual([tx, ACCOUNT, 20]);
  });
  it('sesión inactiva: 401 sin leer la colección', async () => {
    isOwnedActive.mockResolvedValue(false);
    const rejected = { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    expect(await service.list(player, {})).toEqual(rejected);
    expect(await service.get(player, C1)).toEqual(rejected);
    expect(listOwned).not.toHaveBeenCalled();
    expect(getOwned).not.toHaveBeenCalled();
  });
  it('lista vacía y proyección exacta de CardView y EvolutionView', async () => {
    expect(await service.list(player, {})).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
    listOwned.mockResolvedValue({ items: [card(C1)], nextPosition: null });
    const r = await service.list(player, {});
    if (r.kind !== 'page') throw new Error('page');
    const item = r.page.items[0];
    expect(Object.keys(item).sort()).toEqual(
      [
        'descripcion',
        'etapaActual',
        'evoluciones',
        'id',
        'imagenBaseMediaId',
        'nombre',
        'obtenida',
        'unidadId',
      ].sort(),
    );
    expect(item.evoluciones).toHaveLength(3);
    for (const e of item.evoluciones)
      expect(Object.keys(e).sort()).toEqual(
        [
          'costoGemas',
          'disponible',
          'etapa',
          'imagenMediaId',
          'obtenida',
        ].sort(),
      );
  });
  it('cursor: emite, acepta con otro tamaño y lo liga a la cuenta', async () => {
    listOwned.mockResolvedValueOnce({
      items: [card(C1)],
      nextPosition: { cardId: C1 },
    });
    const first = await service.list(player, { limit: '1' });
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('c');
    await service.list(player, { limit: '50', cursor: first.page.nextCursor });
    expect(listOwned.mock.calls[1][2]).toBe(50);
    expect(listOwned.mock.calls[1][3]).toEqual({ cardId: C1 });
    const foreign = { ...(player as object), accountId: C1 } as never;
    expect(
      await service.list(foreign, { cursor: first.page.nextCursor }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
  });
  it('CollectionPositionError es INVALID_CURSOR; la corrupción se propaga', async () => {
    const cursor = cursors.encode({ cardId: C1 }, { accountId: ACCOUNT });
    listOwned.mockRejectedValueOnce(new CollectionPositionError());
    expect(await service.list(player, { cursor })).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    listOwned.mockRejectedValueOnce(
      new PersistenceInvariantError('Carta publicada incompleta.'),
    );
    await expect(service.list(player, { cursor })).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });
  it('límite inválido: VALIDATION_FAILED sin lectura', async () => {
    expect(await service.list(player, { limit: '0' })).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
    expect(read).not.toHaveBeenCalled();
  });
  it('detalle: existente y 404 uniforme', async () => {
    getOwned.mockResolvedValueOnce(card(C1)).mockResolvedValueOnce(null);
    expect((await service.get(player, C1)).kind).toBe('card');
    expect(await service.get(player, C1)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(getOwned).toHaveBeenCalledWith(tx, ACCOUNT, C1);
  });
  it('una carta sin publicación completa es error interno, no dato inventado', async () => {
    getOwned.mockResolvedValue(card(C1, { nombre: null }));
    await expect(service.get(player, C1)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });
});
