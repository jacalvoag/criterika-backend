import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { AdminPageCursor } from '../security/admin-page-cursor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminUnitService } from './admin-unit.service.js';
import type { AdminUnitRecord } from './repositories/admin-unit.repository.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const UNIT = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const admin = {
  accountId: ADMIN,
  sessionId: 's',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
  identityConfirmedAt: null,
  permissions: ['ADMIN_MANAGE'],
} as VerifiedAdmin;
const record = (over: Partial<AdminUnitRecord> = {}): AdminUnitRecord => ({
  id: UNIT,
  nombre: 'N',
  descripcion: 'D',
  orden: 1,
  estado: 'BORRADOR',
  estructuraFijada: false,
  version: 1n,
  cartaId: null,
  nivelesIds: [],
  ...over,
});
const complete = {
  levels: [
    {
      id: 'l',
      orden: 1,
      tipo: 'FINAL_UNIDAD' as const,
      estado: 'PUBLICADO' as const,
    },
  ],
  card: { id: 'c', unidadId: UNIT, estado: 'PUBLICADO' as const },
};

function build() {
  const read = vi.fn();
  const execute = vi.fn();
  const units = {
    get: vi.fn(),
    list: vi.fn(),
    facts: vi.fn(),
    factsOf: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    lockForTransition: vi.fn(),
    setStatus: vi.fn(),
    reorder: vi.fn(),
  };
  units.facts.mockImplementation(async (_tx: unknown, ids: string[]) => ({
    byUnit: new Map(ids.map((id) => [id, { levels: [], card: null }])),
    lastPublishedOrder: null,
  }));
  const at = new Date('2026-11-29T12:00:00Z');
  const service = new AdminUnitService({
    reader: { read } as never,
    executor: { execute } as never,
    units: units as never,
    cursors: new AdminPageCursor(Buffer.alloc(32, 5), 'units'),
    clock: () => at,
  });
  const persist = () =>
    execute.mock.calls.at(-1)![1].persist({} as never, () => at);
  const op = () => execute.mock.calls.at(-1)![1];
  read.mockImplementation(async (_a, _r, work) => ({
    authorized: true,
    value: await work({}),
  }));
  execute.mockResolvedValue({
    kind: 'done',
    status: 200,
    body: {},
    replayed: false,
  });
  return { service, read, execute, units, persist, op, at };
}
const input = {
  id: UNIT,
  motivo: 'Motivo suficiente',
  expectedVersion: 1n,
  key: 'k',
  requestId: 'r',
};

describe('AdminUnitService lecturas', () => {
  it('lista: cursor ligado a la cuenta, versión de catálogo y advertencias', async () => {
    const t = build();
    t.units.list.mockResolvedValue({
      items: [record()],
      nextPosition: { unitId: UNIT },
      catalogVersion: 77n,
    });
    const first = await t.service.list(admin, 'r', {
      limit: 1,
      cursor: undefined,
    });
    if (first.kind !== 'ok') throw new Error('esperado ok');
    expect(first.value).toMatchObject({
      versionCatalogo: 77,
      items: [{ id: UNIT, version: 1 }],
    });
    expect(first.value.items[0].advertencias.length).toBeGreaterThan(0);
    const cursor = first.value.nextCursor!;
    await t.service.list(admin, 'r', { limit: 1, cursor });
    expect(t.units.list).toHaveBeenLastCalledWith(expect.anything(), 1, {
      unitId: UNIT,
    });
    t.units.list.mockClear();
    const other = {
      ...admin,
      accountId: '00000000-0000-4000-8000-000000000002',
    } as VerifiedAdmin;
    expect(await t.service.list(other, 'r', { limit: 1, cursor })).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    expect(
      await t.service.list(admin, 'r', { limit: 1, cursor: 'basura' }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(t.units.list).not.toHaveBeenCalled();
  });
  it('un ancla que ya no existe es cursor inválido; otros fallos se propagan', async () => {
    const t = build();
    t.units.list.mockResolvedValue({
      items: [],
      nextPosition: { unitId: UNIT },
      catalogVersion: 1n,
    });
    const first = await t.service.list(admin, 'r', {
      limit: 1,
      cursor: undefined,
    });
    if (first.kind !== 'ok') throw new Error('esperado ok');
    const cursor = first.value.nextCursor!;
    t.units.list.mockRejectedValue(
      new PersistenceInvariantError('Posición de unidades inválida.'),
    );
    expect(await t.service.list(admin, 'r', { limit: 1, cursor })).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    t.units.list.mockRejectedValue(new PersistenceInvariantError('Otro.'));
    await expect(
      t.service.list(admin, 'r', { limit: 1, cursor }),
    ).rejects.toThrow('Otro.');
  });
  it('una versión de catálogo que no cabe en un número es un fallo, no un redondeo', async () => {
    const t = build();
    t.units.list.mockResolvedValue({
      items: [],
      nextPosition: null,
      catalogVersion: 2n ** 60n,
    });
    await expect(
      t.service.list(admin, 'r', { limit: 1, cursor: undefined }),
    ).rejects.toThrow(PersistenceInvariantError);
  });
  it('detalle: 401 sin autorización, 404 ausente, 200 con advertencias', async () => {
    const t = build();
    t.read.mockResolvedValueOnce({ authorized: false });
    expect(await t.service.get(admin, 'r', UNIT)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    t.units.get.mockResolvedValueOnce(null);
    expect(await t.service.get(admin, 'r', UNIT)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    t.units.get.mockResolvedValueOnce(record());
    expect(await t.service.get(admin, 'r', UNIT)).toMatchObject({
      kind: 'ok',
      value: { id: UNIT },
    });
  });
});

describe('AdminUnitService escrituras', () => {
  it('crear: catálogo lleno es 409 sin efecto', async () => {
    const t = build();
    await t.service.create(admin, {
      fields: { nombre: 'N', descripcion: 'D' },
      key: 'k',
      requestId: 'r',
    });
    t.units.create.mockResolvedValue({ kind: 'catalog_full' });
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(t.op()).toMatchObject({
      method: 'POST',
      route: '/api/v1/admin/units',
    });
    t.units.create.mockResolvedValue({ kind: 'saved', unit: record() });
    expect(await t.persist()).toMatchObject({
      status: 201,
      body: { id: UNIT, estado: 'BORRADOR' },
    });
  });
  it.each([
    ['not_found', 'RESOURCE_NOT_FOUND'],
    ['version_conflict', 'VERSION_CONFLICT'],
  ])('corregir: %s es %s', async (kind, code) => {
    const t = build();
    await t.service.update(admin, { ...input, fields: { nombre: 'X' } });
    t.units.update.mockResolvedValue({ kind });
    await expect(t.persist()).rejects.toMatchObject({ code });
    expect(t.units.update).toHaveBeenCalledWith(expect.anything(), UNIT, 1n, {
      nombre: 'X',
    });
  });
  it('una versión desmesurada nunca coincide ni desborda SQL', async () => {
    const t = build();
    await t.service.update(admin, {
      ...input,
      fields: { nombre: 'X' },
      expectedVersion: 2n ** 70n,
    });
    t.units.update.mockResolvedValue({ kind: 'version_conflict' });
    await expect(t.persist()).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(t.units.update.mock.calls[0][2]).toBe(
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    );
  });
  it('eliminar usa el instante del servidor y confirma 204 sin cuerpo', async () => {
    const t = build();
    await t.service.remove(admin, input);
    t.units.remove.mockResolvedValue({ kind: 'deleted' });
    expect(await t.persist()).toEqual({ status: 204, body: null });
    expect(t.units.remove).toHaveBeenCalledWith(
      expect.anything(),
      UNIT,
      1n,
      t.at,
    );
    t.units.remove.mockResolvedValue({ kind: 'state_conflict' });
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });

  describe('publicar, deshabilitar y habilitar', () => {
    const lock = (t: ReturnType<typeof build>, unit: AdminUnitRecord) =>
      t.units.lockForTransition.mockResolvedValue({ kind: 'locked', unit });
    it.each([
      ['publish', 'PUBLICADO'],
      ['publish', 'DESHABILITADO'],
      ['enable', 'BORRADOR'],
      ['enable', 'PUBLICADO'],
      ['disable', 'BORRADOR'],
      ['disable', 'DESHABILITADO'],
    ] as const)(
      '%s desde %s: 409 sin tocar el estado',
      async (action, estado) => {
        const t = build();
        await t.service[action](admin, input);
        lock(t, record({ estado }));
        await expect(t.persist()).rejects.toMatchObject({
          code: 'STATE_CONFLICT',
        });
        expect(t.units.setStatus).not.toHaveBeenCalled();
      },
    );
    it.each([
      ['publish', 'BORRADOR'],
      ['enable', 'DESHABILITADO'],
    ] as const)(
      '%s con reglas incumplidas: 422 con errores y sin cambiar',
      async (action, estado) => {
        const t = build();
        await t.service[action](admin, input);
        lock(t, record({ estado }));
        t.units.factsOf.mockResolvedValue({ levels: [], card: null });
        await expect(t.persist()).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
          errors: expect.arrayContaining([
            expect.objectContaining({ code: 'NO_LEVELS' }),
          ]),
        });
        expect(t.units.setStatus).not.toHaveBeenCalled();
      },
    );
    it.each([
      ['publish', 'BORRADOR', 'PUBLICADO'],
      ['enable', 'DESHABILITADO', 'PUBLICADO'],
    ] as const)(
      '%s válido: pasa a PUBLICADO',
      async (action, estado, target) => {
        const t = build();
        await t.service[action](admin, input);
        const unit = record({ estado, cartaId: 'c', nivelesIds: ['l'] });
        lock(t, unit);
        t.units.factsOf.mockResolvedValue(complete);
        t.units.setStatus.mockResolvedValue({
          ...unit,
          estado: target,
          version: 2n,
        });
        expect(await t.persist()).toMatchObject({
          status: 200,
          body: { estado: target, version: 2 },
        });
        expect(t.op()).toMatchObject({
          motivo: 'Motivo suficiente',
          route: `/api/v1/admin/units/${UNIT}/${action}`,
        });
      },
    );
    it('deshabilitar no valida dependencias y pasa a DESHABILITADO', async () => {
      const t = build();
      await t.service.disable(admin, input);
      const unit = record({ estado: 'PUBLICADO' });
      lock(t, unit);
      t.units.setStatus.mockResolvedValue({
        ...unit,
        estado: 'DESHABILITADO',
        version: 2n,
      });
      expect(await t.persist()).toMatchObject({
        body: { estado: 'DESHABILITADO' },
      });
      expect(t.units.factsOf).not.toHaveBeenCalled();
    });
    it.each(['not_found', 'version_conflict'])(
      '%s se propaga como rechazo',
      async (kind) => {
        const t = build();
        await t.service.publish(admin, input);
        t.units.lockForTransition.mockResolvedValue({ kind });
        await expect(t.persist()).rejects.toBeDefined();
      },
    );
  });

  describe('reordenar', () => {
    const reorder = {
      ids: [UNIT],
      expectedVersion: 9n,
      key: 'k',
      requestId: 'r',
    };
    it('éxito: unidades en el orden nuevo y nueva versión de catálogo', async () => {
      const t = build();
      await t.service.reorder(admin, reorder);
      t.units.reorder.mockResolvedValue({
        kind: 'saved',
        items: [record()],
        catalogVersion: 12n,
      });
      expect(await t.persist()).toMatchObject({
        status: 200,
        body: { versionCatalogo: 12, nextCursor: null, items: [{ id: UNIT }] },
      });
      expect(t.units.reorder.mock.calls[0][1]).toBe(9n);
      expect(t.op()).toMatchObject({
        route: '/api/v1/admin/units/order',
        fingerprint: { ids: [UNIT], version: '9' },
      });
    });
    it('el validador aplica las reglas del tramo usado', async () => {
      const t = build();
      await t.service.reorder(admin, { ...reorder, ids: ['b', 'a'] });
      t.units.reorder.mockImplementation(async (_tx, _v, _ids, validate) => {
        const verdict = validate([
          { id: 'a', estructuraFijada: false },
          { id: 'b', estructuraFijada: true },
        ]);
        return verdict.ok
          ? { kind: 'saved', items: [], catalogVersion: 1n }
          : { kind: 'structure_locked' };
      });
      await expect(t.persist()).rejects.toMatchObject({
        code: 'STRUCTURE_LOCKED',
      });
    });
    it('los conjuntos incompletos o desconocidos son 422 con errores legibles', async () => {
      const t = build();
      await t.service.reorder(admin, reorder);
      t.units.reorder.mockResolvedValue({
        kind: 'invalid',
        violations: [
          { code: 'MISSING_IDS', ids: ['x'] },
          { code: 'UNKNOWN_IDS', ids: ['y'] },
        ],
      });
      await expect(t.persist()).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        errors: [
          {
            path: 'idsOrdenados',
            code: 'MISSING_IDS',
            message: 'La lista omite unidades del catálogo.',
          },
          {
            path: 'idsOrdenados',
            code: 'UNKNOWN_IDS',
            message: 'La lista incluye unidades que no existen.',
          },
        ],
      });
    });
    it('la validación no filtra identificadores en los errores', async () => {
      const t = build();
      await t.service.reorder(admin, reorder);
      t.units.reorder.mockResolvedValue({
        kind: 'invalid',
        violations: [{ code: 'DUPLICATE_IDS', ids: ['secreto'] }],
      });
      const error = await t.persist().then(
        () => null,
        (e: { errors: unknown }) => e,
      );
      expect(JSON.stringify(error?.errors)).not.toContain('secreto');
    });
    it('versión de catálogo vieja: 412', async () => {
      const t = build();
      await t.service.reorder(admin, reorder);
      t.units.reorder.mockResolvedValue({ kind: 'version_conflict' });
      await expect(t.persist()).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
    });
  });
});
