import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { AdminPageCursor } from '../security/admin-page-cursor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminWriteRejection } from '../security/admin-write-executor.js';
import { AdminTermService } from './admin-term.service.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const TERM = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const admin = {
  accountId: ADMIN,
  sessionId: 's',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
  identityConfirmedAt: null,
  permissions: ['ADMIN_MANAGE'],
} as VerifiedAdmin;
const snapshot = (over = {}) => ({
  id: TERM,
  nombre: 'N',
  categoria: 'C',
  definicion: 'D',
  ejemplo: 'E',
  fuenteUrl: null,
  estado: 'BORRADOR' as const,
  version: 1n,
  tieneCambiosSinPublicar: true,
  ...over,
});

function build() {
  const read = vi.fn();
  const execute = vi.fn();
  const reads = { get: vi.fn(), list: vi.fn() };
  const writes = {
    create: vi.fn(),
    patch: vi.fn(),
    publish: vi.fn(),
    setEnabled: vi.fn(),
    remove: vi.fn(),
  };
  const cursors = new AdminPageCursor(Buffer.alloc(32, 3), 'terms');
  const service = new AdminTermService({
    reader: { read } as never,
    executor: { execute } as never,
    reads: reads as never,
    writes: writes as never,
    cursors,
  });
  /** Runs `persist` as the executor would, returning its outcome. */
  const runPersist = async () => {
    const op = execute.mock.calls.at(-1)![1];
    return op.persist({} as never, () => new Date());
  };
  return { service, read, execute, reads, writes, cursors, runPersist };
}

describe('AdminTermService lecturas', () => {
  it('pagina con cursor firmado ligado a la cuenta y a q', async () => {
    const t = build();
    t.read.mockImplementation(async (_a, _r, work) => ({
      authorized: true,
      value: await work({}),
    }));
    t.reads.list.mockResolvedValue({
      items: [snapshot()],
      nextPosition: { termId: TERM },
    });
    const first = await t.service.list(admin, 'r', {
      limit: 1,
      cursor: undefined,
      q: 'x',
    });
    if (first.kind !== 'ok') throw new Error('esperado ok');
    expect(first.value.items[0]).toMatchObject({
      id: TERM,
      version: 1,
      tieneCambiosSinPublicar: true,
    });
    const cursor = first.value.nextCursor!;
    expect(cursor).toBeTruthy();
    await t.service.list(admin, 'r', { limit: 1, cursor, q: 'x' });
    expect(t.reads.list).toHaveBeenLastCalledWith(
      expect.anything(),
      { q: 'x' },
      1,
      { termId: TERM },
    );
    // Otro filtro o otra cuenta: cursor inválido y sin consultar.
    t.reads.list.mockClear();
    expect(
      await t.service.list(admin, 'r', { limit: 1, cursor, q: 'y' }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(
      await t.service.list(admin, 'r', { limit: 1, cursor, q: undefined }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(
      await t.service.list(
        { ...admin, accountId: '00000000-0000-4000-8000-000000000002' },
        'r',
        { limit: 1, cursor, q: 'x' },
      ),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(t.reads.list).not.toHaveBeenCalled();
  });

  it('un ancla fuera del filtro o borrada es cursor inválido; otros errores se propagan', async () => {
    const t = build();
    t.read.mockImplementation(async (_a, _r, work) => ({
      authorized: true,
      value: await work({}),
    }));
    t.reads.list.mockResolvedValue({
      items: [],
      nextPosition: { termId: TERM },
    });
    const first = await t.service.list(admin, 'r', {
      limit: 1,
      cursor: undefined,
      q: undefined,
    });
    if (first.kind !== 'ok') throw new Error('esperado ok');
    const cursor = first.value.nextCursor!;
    t.reads.list.mockRejectedValue(
      new PersistenceInvariantError('Posición de términos inválida.'),
    );
    expect(
      await t.service.list(admin, 'r', { limit: 1, cursor, q: undefined }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    t.reads.list.mockRejectedValue(
      new PersistenceInvariantError('Otro fallo.'),
    );
    await expect(
      t.service.list(admin, 'r', { limit: 1, cursor, q: undefined }),
    ).rejects.toThrow('Otro fallo.');
  });

  it('sin autorización: 401; término ausente: 404', async () => {
    const t = build();
    t.read.mockResolvedValue({ authorized: false });
    expect(await t.service.get(admin, 'r', TERM)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(
      await t.service.list(admin, 'r', {
        limit: 1,
        cursor: undefined,
        q: undefined,
      }),
    ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
    t.read.mockImplementation(async (_a, _r, work) => ({
      authorized: true,
      value: await work({}),
    }));
    t.reads.get.mockResolvedValue(null);
    expect(await t.service.get(admin, 'r', TERM)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('una versión que no cabe en un número JSON es un fallo de invariante, no un redondeo', async () => {
    const t = build();
    t.read.mockImplementation(async (_a, _r, work) => ({
      authorized: true,
      value: await work({}),
    }));
    t.reads.get.mockResolvedValue(snapshot({ version: 2n ** 60n }));
    await expect(t.service.get(admin, 'r', TERM)).rejects.toThrow(
      PersistenceInvariantError,
    );
  });
});

describe('AdminTermService escrituras', () => {
  const done = (status: number, body: unknown, replayed = false) => ({
    kind: 'done',
    status,
    body,
    replayed,
  });

  it('crear: POST, ruta de la colección y 201 con el término proyectado', async () => {
    const t = build();
    t.execute.mockResolvedValue(done(201, { id: TERM, version: 1 }));
    t.writes.create.mockResolvedValue(snapshot());
    const fields = {
      nombre: 'N',
      categoria: 'C',
      definicion: 'D',
      ejemplo: 'E',
      fuenteUrl: null,
    };
    const r = await t.service.create(admin, {
      fields,
      key: 'k',
      requestId: 'r',
    });
    expect(r).toMatchObject({ kind: 'saved', status: 201, replayed: false });
    expect(t.execute.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      route: '/api/v1/admin/terms',
      key: 'k',
      fingerprint: { fields },
    });
    expect(t.execute.mock.calls[0][1].motivo).toBeUndefined();
    expect(await t.runPersist()).toMatchObject({
      status: 201,
      body: { id: TERM, version: 1, estado: 'BORRADOR' },
    });
  });

  it.each(['publish', 'disable', 'enable'] as const)(
    '%s: motivo en el contexto, ruta propia y huella con motivo y versión',
    async (action) => {
      const t = build();
      t.execute.mockResolvedValue(done(200, { id: TERM, version: 2 }));
      t.writes.publish.mockResolvedValue({
        kind: 'saved',
        term: snapshot({ version: 2n }),
      });
      t.writes.setEnabled.mockResolvedValue({
        kind: 'saved',
        term: snapshot({ version: 2n }),
      });
      await t.service[action](admin, {
        id: TERM,
        motivo: 'Motivo suficiente',
        expectedVersion: 1n,
        key: 'k',
        requestId: 'r',
      });
      expect(t.execute.mock.calls[0][1]).toMatchObject({
        method: 'POST',
        route: `/api/v1/admin/terms/${TERM}/${action}`,
        motivo: 'Motivo suficiente',
        fingerprint: { motivo: 'Motivo suficiente', version: '1' },
      });
      await t.runPersist();
      if (action === 'publish')
        expect(t.writes.publish).toHaveBeenCalledWith(
          expect.anything(),
          TERM,
          1n,
        );
      else
        expect(t.writes.setEnabled).toHaveBeenCalledWith(
          expect.anything(),
          TERM,
          1n,
          action === 'enable',
        );
    },
  );

  it.each([
    ['not_found', 'RESOURCE_NOT_FOUND'],
    ['version_conflict', 'VERSION_CONFLICT'],
    ['state_conflict', 'STATE_CONFLICT'],
    ['in_use', 'STATE_CONFLICT'],
  ])(
    'un resultado %s se rechaza como %s (revierte clave y auditoría)',
    async (kind, code) => {
      const t = build();
      t.execute.mockResolvedValue({ kind: 'rejected', code });
      t.writes.remove.mockResolvedValue({ kind });
      await t.service.remove(admin, {
        id: TERM,
        expectedVersion: 1n,
        key: 'k',
        requestId: 'r',
      });
      await expect(t.runPersist()).rejects.toMatchObject({ code });
      await expect(t.runPersist()).rejects.toBeInstanceOf(AdminWriteRejection);
    },
  );

  it('eliminar: 204 sin cuerpo y repetición sin término', async () => {
    const t = build();
    t.execute.mockResolvedValue(done(204, null, true));
    t.writes.remove.mockResolvedValue({ kind: 'deleted' });
    expect(
      await t.service.remove(admin, {
        id: TERM,
        expectedVersion: 1n,
        key: 'k',
        requestId: 'r',
      }),
    ).toEqual({
      kind: 'saved',
      status: 204,
      term: null,
      replayed: true,
    });
    expect(await t.runPersist()).toEqual({ status: 204, body: null });
  });

  it('una versión mayor que el máximo representable nunca coincide, sin desbordar SQL', async () => {
    const t = build();
    t.execute.mockResolvedValue(done(200, {}));
    t.writes.patch.mockResolvedValue({ kind: 'version_conflict' });
    await t.service.patch(admin, {
      id: TERM,
      fields: { nombre: 'x' },
      expectedVersion: 2n ** 70n,
      key: 'k',
      requestId: 'r',
    });
    await expect(t.runPersist()).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(t.writes.patch).toHaveBeenCalledWith(
      expect.anything(),
      TERM,
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      { nombre: 'x' },
    );
  });

  it('los rechazos del ejecutor se devuelven tal cual', async () => {
    const t = build();
    t.execute.mockResolvedValue({
      kind: 'rejected',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(
      await t.service.create(admin, {
        fields: {
          nombre: 'N',
          categoria: 'C',
          definicion: 'D',
          ejemplo: 'E',
          fuenteUrl: null,
        },
        key: 'k',
        requestId: 'r',
      }),
    ).toEqual({ kind: 'rejected', code: 'IDEMPOTENCY_KEY_REUSED' });
  });
});
