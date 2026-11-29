import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { AdminLegalCursorProtection } from './admin-legal-cursor.js';
import { AdminLegalQueryService } from './admin-legal-query.service.js';
import { AdminLegalPositionError } from './repositories/admin-legal-read.repository.js';
import type { AdminLegalDocumentSnapshot } from './repositories/legal-document.types.js';

const ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';
const admin = {
  accountId: ADMIN_ID,
  sessionId: 's1',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN_ID },
} as never;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const doc = (n: number, extra: Partial<AdminLegalDocumentSnapshot> = {}) =>
  ({
    id: id(n),
    tipo: 'TERMINOS',
    version: `v${n}`,
    contenidoMarkdown: 'x'.repeat(60),
    tipoCambio: 'EDITORIAL',
    finalidades: [],
    publicadoEn: null,
    sha256: null,
    versionRecurso: BigInt(n),
    requiereAceptacion: true,
    vigente: false,
    ...extra,
  }) as AdminLegalDocumentSnapshot;

function setup(options: { locked?: boolean; active?: boolean } = {}) {
  const calls: string[] = [];
  const tx = {
    query: vi.fn(async () => {
      calls.push('lock');
      return { rowCount: options.locked === false ? 0 : 1, rows: [] };
    }),
  } as unknown as PoolClient;
  const clock = new Date('2026-11-01T00:00:00Z');
  const contexts: unknown[] = [];
  const runSnapshot = vi.fn(
    async <T>(context: unknown, work: (t: PoolClient) => Promise<T>) => {
      contexts.push(context);
      calls.push('begin');
      return work(tx);
    },
  );
  const findActive = vi.fn(async () => {
    calls.push('session');
    return options.active === false ? null : ({} as never);
  });
  const lockForRead = vi.fn(async () => {
    calls.push('session-lock');
  });
  const list = vi.fn(async () => {
    calls.push('list');
    return { items: [doc(1), doc(2)], nextPosition: { documentId: id(2) } };
  });
  const get = vi.fn(async (_tx: PoolClient, wanted: string) => {
    calls.push('get');
    return wanted === id(1) ? doc(1) : null;
  });
  const cursors = new AdminLegalCursorProtection(Buffer.alloc(32, 9));
  const service = new AdminLegalQueryService({
    runner: { runSnapshot } as never,
    sessions: { findActive, lockForRead },
    legal: { list, get } as never,
    cursors,
    clock: () => {
      calls.push('clock');
      return clock;
    },
  });
  return {
    service,
    calls,
    runSnapshot,
    findActive,
    lockForRead,
    list,
    get,
    cursors,
    clock,
    tx,
    contexts,
  };
}

describe('AdminLegalQueryService', () => {
  it('contexto de administrador, bloqueo, reloj nuevo, sesión y solo después la lectura', async () => {
    const t = setup();
    const r = await t.service.list(admin, {}, 'req-1');
    expect(r.kind).toBe('page');
    expect(t.calls).toEqual([
      'begin',
      'lock',
      'clock',
      'session',
      'session-lock',
      'clock',
      'session',
      'list',
    ]);
    expect(t.contexts).toEqual([
      { tipo: 'ADMINISTRADOR', actorId: ADMIN_ID, requestId: 'req-1' },
    ]);
    expect(t.findActive).toHaveBeenCalledWith(
      t.tx,
      ADMIN_ID,
      's1',
      'ADMINISTRADOR',
      t.clock,
    );
  });

  it('cuenta no habilitada o sesión inactiva: 401 sin leer documentos', async () => {
    for (const options of [{ locked: false }, { active: false }]) {
      const t = setup(options);
      expect(await t.service.list(admin, {}, 'r')).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      expect(await t.service.get(admin, id(1), 'r')).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      expect(t.list).not.toHaveBeenCalled();
      expect(t.get).not.toHaveBeenCalled();
      expect(t.lockForRead).not.toHaveBeenCalled();
    }
  });

  it('vencimiento durante el bloqueo de sesión: la comprobación definitiva rechaza sin leer', async () => {
    const t = setup();
    t.findActive.mockImplementationOnce(async () => {
      t.calls.push('session');
      return {} as never;
    });
    t.findActive.mockImplementationOnce(async () => {
      t.calls.push('session');
      return null;
    });
    expect(await t.service.list(admin, {}, 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(t.calls).toEqual([
      'begin',
      'lock',
      'clock',
      'session',
      'session-lock',
      'clock',
      'session',
    ]);
    expect(t.list).not.toHaveBeenCalled();
  });

  it('límite fuera de regla: 422 sin abrir transacción', async () => {
    const t = setup();
    for (const limit of ['0', '101', 'x'])
      expect(await t.service.list(admin, { limit }, 'r')).toEqual({
        kind: 'rejected',
        code: 'VALIDATION_FAILED',
      });
    expect(t.runSnapshot).not.toHaveBeenCalled();
  });

  it('cursor propio funciona; de otro administrador o malformado: INVALID_CURSOR sin transacción', async () => {
    const t = setup();
    const first = await t.service.list(admin, { limit: '2' }, 'r');
    if (first.kind !== 'page') throw new Error('sin página');
    expect(first.page.items.map((d) => d.id)).toEqual([id(1), id(2)]);
    const cursor = first.page.nextCursor!;
    t.runSnapshot.mockClear();
    t.list.mockClear();
    await t.service.list(admin, { cursor }, 'r');
    expect(t.list).toHaveBeenCalledWith(t.tx, 20, { documentId: id(2) });
    t.runSnapshot.mockClear();
    const other = { ...(admin as object), accountId: id(777) } as never;
    for (const [who, c] of [
      [other, cursor],
      [admin, 'abc'],
    ] as const)
      expect(await t.service.list(who, { cursor: c }, 'r')).toEqual({
        kind: 'rejected',
        code: 'INVALID_CURSOR',
      });
    expect(t.runSnapshot).not.toHaveBeenCalled();
  });

  it('ancla inexistente: INVALID_CURSOR; otros errores se propagan', async () => {
    const t = setup();
    const cursor = t.cursors.encode(
      { documentId: id(5) },
      { accountId: ADMIN_ID },
    );
    t.list.mockRejectedValueOnce(new AdminLegalPositionError());
    expect(await t.service.list(admin, { cursor }, 'r')).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    t.list.mockRejectedValueOnce(new Error('relación secreta'));
    await expect(t.service.list(admin, { cursor }, 'r')).rejects.toThrow(
      'relación secreta',
    );
  });

  it('catálogo vacío: items [] y nextCursor null', async () => {
    const t = setup();
    t.list.mockResolvedValueOnce({ items: [], nextPosition: null } as never);
    expect(await t.service.list(admin, {}, 'r')).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
  });

  it('proyecta exactamente el contrato y no filtra banderas internas', async () => {
    const t = setup();
    const r = await t.service.list(admin, {}, 'r');
    if (r.kind !== 'page') throw new Error('sin página');
    expect(JSON.stringify(r.page)).not.toMatch(/requiereAceptacion|vigente/);
    expect(typeof r.page.items[0].versionRecurso).toBe('number');
  });

  it('detalle: existente, inexistente y versión no representable', async () => {
    const t = setup();
    const found = await t.service.get(admin, id(1), 'r');
    expect(found).toMatchObject({ kind: 'document', document: { id: id(1) } });
    expect(await t.service.get(admin, id(9), 'r')).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    t.get.mockResolvedValueOnce(
      doc(1, { versionRecurso: BigInt(Number.MAX_SAFE_INTEGER) + 1n }),
    );
    await expect(t.service.get(admin, id(1), 'r')).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });

  describe('fallo de serialización', () => {
    const failure = () =>
      Object.assign(new Error('serialize'), { code: '40001' });
    it('se reintenta una vez en una transacción nueva', async () => {
      const t = setup();
      t.list.mockRejectedValueOnce(failure());
      const r = await t.service.list(admin, {}, 'r');
      expect(r.kind).toBe('page');
      expect(t.runSnapshot).toHaveBeenCalledTimes(2);
    });
    it('un segundo fallo se propaga; otro código no se reintenta', async () => {
      const t = setup();
      t.list.mockRejectedValue(failure());
      await expect(t.service.list(admin, {}, 'r')).rejects.toThrow('serialize');
      expect(t.runSnapshot).toHaveBeenCalledTimes(2);
      const u = setup();
      u.list.mockRejectedValue(
        Object.assign(new Error('otro'), { code: '23505' }),
      );
      await expect(u.service.list(admin, {}, 'r')).rejects.toThrow('otro');
      expect(u.runSnapshot).toHaveBeenCalledTimes(1);
    });
  });
});
