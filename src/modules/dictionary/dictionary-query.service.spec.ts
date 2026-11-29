import { DictionaryCursorProtection } from './dictionary-cursor.js';
import { DictionaryQueryService } from './dictionary-query.service.js';
import {
  DictionaryPositionError,
  type UnlockedTerm,
} from './repositories/dictionary-read.repository.js';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const player = {
  accountId: ACCOUNT,
  sessionId: 'sesion-1',
  actor: { tipo: 'JUGADOR' as const, actorId: ACCOUNT },
  identityConfirmedAt: null,
} as never;
const term = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    nombre: 'Privacidad',
    categoria: 'Principios',
    definicion: 'd',
    ejemplo: 'e',
    fuenteUrl: null,
    estado: 'PUBLICADO',
    jugadorId: ACCOUNT,
    ...extra,
  }) as unknown as UnlockedTerm;
const T1 = '5a3d816f-a27e-4ebf-8183-cf6071829304';

describe('DictionaryQueryService', () => {
  const tx = { tag: 'tx' };
  const read = vi.fn();
  const isOwnedActive = vi.fn();
  const list = vi.fn();
  const get = vi.fn();
  const cursors = new DictionaryCursorProtection(Buffer.alloc(32, 4));
  const now = new Date('2026-11-28T12:00:00.000Z');
  const service = new DictionaryQueryService({
    runner: { read },
    management: { isOwnedActive },
    dictionary: { list, get },
    cursors,
    clock: () => now,
  });

  beforeEach(() => {
    read.mockReset().mockImplementation((work) => work(tx));
    isOwnedActive.mockReset().mockResolvedValue(true);
    list.mockReset().mockResolvedValue({ items: [], nextPosition: null });
    get.mockReset();
  });

  it('una sola lectura por solicitud y revalida con el reloj antes de leer', async () => {
    await service.list(player, {});
    expect(read).toHaveBeenCalledTimes(1);
    expect(isOwnedActive).toHaveBeenCalledWith(tx, ACCOUNT, 'sesion-1', now);
    expect(isOwnedActive.mock.invocationCallOrder[0]).toBeLessThan(
      list.mock.invocationCallOrder[0],
    );
    expect(list.mock.calls[0][0]).toBe(tx);
    expect(list.mock.calls[0][1]).toBe(ACCOUNT);
  });
  it('sesión inactiva: 401 sin leer términos', async () => {
    isOwnedActive.mockResolvedValue(false);
    const rejected = { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    expect(await service.list(player, {})).toEqual(rejected);
    expect(await service.get(player, T1)).toEqual(rejected);
    expect(list).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
  it('lista vacía y proyección exacta', async () => {
    expect(await service.list(player, {})).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
    list.mockResolvedValue({ items: [term(T1)], nextPosition: null });
    const r = await service.list(player, {});
    if (r.kind !== 'page') throw new Error('page');
    expect(Object.keys(r.page.items[0]).sort()).toEqual(
      [
        'categoria',
        'definicion',
        'ejemplo',
        'fuenteUrl',
        'id',
        'nombre',
      ].sort(),
    );
    expect(r.page.items[0].fuenteUrl).toBeNull();
  });
  it('emite cursor y lo acepta con los mismos filtros aunque cambie limit', async () => {
    list.mockResolvedValueOnce({
      items: [term(T1)],
      nextPosition: { termId: T1 },
    });
    const first = await service.list(player, { q: 'priv', limit: '1' });
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('c');
    await service.list(player, {
      q: 'priv',
      limit: '50',
      cursor: first.page.nextCursor,
    });
    expect(list.mock.calls[1][4]).toEqual({ termId: T1 });
    expect(list.mock.calls[1][2]).toEqual({ q: 'priv' });
    expect(list.mock.calls[1][3]).toBe(50);
  });
  it('cursor de otros filtros: INVALID_CURSOR sin abrir lectura', async () => {
    const cursor = cursors.encode(
      { termId: T1 },
      { accountId: ACCOUNT, filters: { q: 'priv' } },
    );
    expect(await service.list(player, { q: 'otro', cursor })).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    expect(read).not.toHaveBeenCalled();
  });
  it('DictionaryPositionError es INVALID_CURSOR; otros errores se propagan', async () => {
    const cursor = cursors.encode(
      { termId: T1 },
      { accountId: ACCOUNT, filters: {} },
    );
    list.mockRejectedValueOnce(new DictionaryPositionError());
    expect(await service.list(player, { cursor })).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    list.mockRejectedValueOnce(new Error('SQL roto'));
    await expect(service.list(player, { cursor })).rejects.toThrow('SQL roto');
  });
  it('filtros inválidos: VALIDATION_FAILED sin lectura', async () => {
    expect(await service.list(player, { limit: '0' })).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
    expect(read).not.toHaveBeenCalled();
  });
  it('detalle: existente y 404 uniforme', async () => {
    get.mockResolvedValueOnce(term(T1)).mockResolvedValueOnce(null);
    expect((await service.get(player, T1)).kind).toBe('term');
    expect(await service.get(player, T1)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(get).toHaveBeenCalledWith(tx, ACCOUNT, T1);
  });
});
