import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { LearningPathCursorProtection } from './learning-path-cursor.js';
import { LearningPathQueryService } from './learning-path-query.service.js';
import type { PathLevelInput, PathUnitInput } from './learning-path.types.js';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const player = {
  accountId: ACCOUNT,
  sessionId: 's1',
  actor: { tipo: 'JUGADOR', actorId: ACCOUNT },
  identityConfirmedAt: null,
} as never;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const level = (
  n: number,
  orden: number,
  extra: Partial<PathLevelInput> = {},
): PathLevelInput => ({
  id: id(n),
  nombre: `Nivel ${n}`,
  orden,
  tipo: 'NORMAL',
  estado: 'PUBLICADO',
  completado: false,
  ...extra,
});
const unit = (
  n: number,
  orden: number,
  niveles: PathLevelInput[],
  extra: Partial<PathUnitInput> = {},
): PathUnitInput => ({
  id: id(n),
  nombre: `Unidad ${n}`,
  descripcion: `Descripción ${n}`,
  orden,
  estado: 'PUBLICADO',
  estadoCarta: 'PUBLICADO',
  niveles,
  ...extra,
});

function setup(units: PathUnitInput[], active = true) {
  const calls: string[] = [];
  const tx = {} as PoolClient;
  const clock = new Date('2026-11-01T00:00:00Z');
  const isOwnedActive = vi.fn(async () => {
    calls.push('session');
    return active;
  });
  const findForPlayer = vi.fn(async () => {
    calls.push('path');
    return structuredClone(units);
  });
  const read = vi.fn(async <T>(work: (t: PoolClient) => Promise<T>) => {
    calls.push('read');
    return work(tx);
  });
  const cursors = new LearningPathCursorProtection(Buffer.alloc(32, 9));
  const service = new LearningPathQueryService({
    runner: { read: read as never },
    management: { isOwnedActive },
    path: { findForPlayer },
    cursors,
    clock: () => {
      calls.push('clock');
      return clock;
    },
  });
  return {
    service,
    calls,
    isOwnedActive,
    findForPlayer,
    read,
    cursors,
    clock,
    tx,
  };
}
const page = async (
  s: LearningPathQueryService,
  q: Record<string, unknown> = {},
) => {
  const r = await s.list(player, q);
  if (r.kind !== 'page') throw new Error(JSON.stringify(r));
  return r.page;
};

describe('LearningPathQueryService', () => {
  const two = [
    unit(1, 1, [level(11, 1), level(12, 2)]),
    unit(2, 2, [level(21, 1), level(22, 2)]),
    unit(3, 3, [level(31, 1)]),
  ];

  it('una lectura: reloj dentro, sesión primero y luego el camino completo', async () => {
    const t = setup(two);
    await page(t.service);
    expect(t.calls).toEqual(['read', 'clock', 'session', 'path']);
    expect(t.isOwnedActive).toHaveBeenCalledWith(t.tx, ACCOUNT, 's1', t.clock);
    expect(t.findForPlayer).toHaveBeenCalledWith(t.tx, ACCOUNT);
  });

  it('el límite cuenta unidades completas, no niveles', async () => {
    const r = await page(setup(two).service, { limit: '1' });
    expect(r.items.map((u) => u.id)).toEqual([id(1)]);
    expect(r.items[0].niveles).toHaveLength(2);
    expect(r.nextCursor).not.toBeNull();
  });

  it('prerrequisito entre páginas: la segunda página no se reinicia', async () => {
    const t = setup(two);
    const first = await page(t.service, { limit: '1' });
    const second = await page(t.service, {
      limit: '1',
      cursor: first.nextCursor!,
    });
    expect(second.items[0].id).toBe(id(2));
    expect(second.items[0].niveles[0]).toMatchObject({
      disponible: false,
      motivoNoDisponible: 'PRERREQUISITO',
    });
  });

  it('al completar el prerrequisito la segunda página se habilita con el mismo tamaño', async () => {
    const done = [
      unit(1, 1, [
        level(11, 1, { completado: true }),
        level(12, 2, { completado: true }),
      ]),
      ...two.slice(1),
    ];
    const t = setup(done);
    const first = await page(t.service, { limit: '1' });
    expect(first.items[0].completada).toBe(true);
    const second = await page(t.service, {
      limit: '1',
      cursor: first.nextCursor!,
    });
    expect(second.items[0].niveles[0]).toMatchObject({
      disponible: true,
      motivoNoDisponible: null,
    });
    expect(second.items[0].niveles[1]).toMatchObject({
      motivoNoDisponible: 'PRERREQUISITO',
    });
  });

  it('paginar y concatenar equivale a la lista completa; el tamaño puede variar', async () => {
    const t = setup(two);
    const all = (await page(t.service)).items;
    const seen = [];
    let cursor: string | undefined;
    let limit = '2';
    for (let i = 0; i < 5; i++) {
      const r = await page(t.service, { limit, ...(cursor ? { cursor } : {}) });
      seen.push(...r.items);
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
      limit = '1';
    }
    expect(seen).toEqual(all);
  });

  it('última página exacta: nextCursor null; vacío: items []', async () => {
    expect(
      (await page(setup(two).service, { limit: '3' })).nextCursor,
    ).toBeNull();
    expect(await page(setup([]).service)).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('reglas existentes: borradores y unidades sin niveles visibles no aparecen', async () => {
    const t = setup([
      unit(1, 1, [level(11, 1), level(12, 2, { estado: 'BORRADOR' })]),
      unit(2, 2, [level(21, 1, { estado: 'BORRADOR' })]),
      unit(3, 3, [level(31, 1)], { estado: 'BORRADOR' }),
    ]);
    const r = await page(t.service);
    expect(r.items.map((u) => u.id)).toEqual([id(1)]);
    expect(r.items[0].niveles.map((l) => l.id)).toEqual([id(11)]);
  });

  it('deshabilitados no se saltan y el progreso se conserva', async () => {
    const t = setup([
      unit(1, 1, [
        level(11, 1, { estado: 'DESHABILITADO', completado: true }),
        level(12, 2, { estado: 'DESHABILITADO' }),
        level(13, 3),
      ]),
      unit(2, 2, [level(21, 1)], { estado: 'DESHABILITADO' }),
    ]);
    const [u1, u2] = (await page(t.service)).items;
    expect(u1.nivelesCompletados).toBe(1);
    expect(u1.niveles[0]).toMatchObject({
      completado: true,
      motivoNoDisponible: 'DESHABILITADO',
    });
    expect(u1.niveles[2].motivoNoDisponible).toBe('PRERREQUISITO');
    expect(u2.niveles[0].motivoNoDisponible).toBe('UNIDAD_DESHABILITADA');
  });

  it('nivel final sin carta publicada: CARTA_NO_DISPONIBLE', async () => {
    const t = setup([
      unit(1, 1, [level(11, 1, { tipo: 'FINAL_UNIDAD' })], {
        estadoCarta: null,
      }),
    ]);
    expect((await page(t.service)).items[0].niveles[0].motivoNoDisponible).toBe(
      'CARTA_NO_DISPONIBLE',
    );
  });

  it('proyección exacta del contrato', async () => {
    const r = await page(setup(two).service);
    expect(Object.keys(r).sort()).toEqual(['items', 'nextCursor']);
    expect(Object.keys(r.items[0]).sort()).toEqual([
      'completada',
      'descripcion',
      'id',
      'niveles',
      'nivelesCompletados',
      'nombre',
      'orden',
    ]);
    expect(Object.keys(r.items[0].niveles[0]).sort()).toEqual([
      'completado',
      'disponible',
      'id',
      'motivoNoDisponible',
      'nombre',
      'orden',
      'tipo',
    ]);
  });

  it('cursor inválido o de otra cuenta: INVALID_CURSOR sin abrir lectura', async () => {
    const t = setup(two);
    const foreign = t.cursors.encode({ unitId: id(1) }, { accountId: id(999) });
    for (const cursor of ['abc', foreign]) {
      expect(await t.service.list(player, { cursor })).toEqual({
        kind: 'rejected',
        code: 'INVALID_CURSOR',
      });
    }
    expect(t.read).not.toHaveBeenCalled();
  });

  it('ancla que deja de ser visible: INVALID_CURSOR', async () => {
    const first = await page(setup(two).service, { limit: '2' });
    const gone = setup([two[0], two[2]]);
    expect(
      await gone.service.list(player, { cursor: first.nextCursor! }),
    ).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
    const draft = setup([two[0], { ...two[1], estado: 'BORRADOR' }, two[2]]);
    expect(
      await draft.service.list(player, { cursor: first.nextCursor! }),
    ).toEqual({
      kind: 'rejected',
      code: 'INVALID_CURSOR',
    });
  });

  it('límite fuera de regla: VALIDATION_FAILED sin abrir lectura', async () => {
    const t = setup(two);
    for (const limit of ['0', '101', 'x'])
      expect(await t.service.list(player, { limit })).toEqual({
        kind: 'rejected',
        code: 'VALIDATION_FAILED',
      });
    expect(t.read).not.toHaveBeenCalled();
  });

  it('sesión inactiva: 401 sin leer el camino', async () => {
    const t = setup(two, false);
    expect(await t.service.list(player, {})).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(t.findForPlayer).not.toHaveBeenCalled();
  });

  describe('textos Unicode: el límite cuenta puntos de código', () => {
    const emoji = (count: number) => '😀'.repeat(count);
    it('nombres de 120 y descripción de 2000 puntos suplementarios se conservan completos', async () => {
      const t = setup([
        unit(1, 1, [level(11, 1, { nombre: emoji(120) })], {
          nombre: emoji(120),
          descripcion: emoji(2000),
        }),
      ]);
      const [u] = (await page(t.service)).items;
      expect(u.nombre).toBe(emoji(120));
      expect(u.descripcion).toBe(emoji(2000));
      expect(u.niveles[0].nombre).toBe(emoji(120));
    });
    it.each([
      ['nombre de unidad de 121', { nombre: emoji(121) }, {}],
      ['descripción de 2001', { descripcion: emoji(2001) }, {}],
      ['nombre de nivel de 121', {}, { nombre: emoji(121) }],
    ])('%s: invariante, sin truncar', async (_n, unitExtra, levelExtra) => {
      const t = setup([unit(1, 1, [level(11, 1, levelExtra)], unitExtra)]);
      await expect(t.service.list(player, {})).rejects.toBeInstanceOf(
        PersistenceInvariantError,
      );
    });
  });

  describe('invariantes: error interno, sin reparar ni truncar', () => {
    it.each([
      [
        'orden de unidad duplicado',
        [unit(1, 1, [level(11, 1)]), unit(2, 1, [level(21, 1)])],
      ],
      ['orden de nivel duplicado', [unit(1, 1, [level(11, 1), level(12, 1)])]],
      [
        'nivel sin nombre publicado',
        [unit(1, 1, [level(11, 1, { nombre: null as never })])],
      ],
      ['descripción vacía', [unit(1, 1, [level(11, 1)], { descripcion: '' })]],
      [
        'más de 100 niveles',
        [
          unit(
            1,
            1,
            Array.from({ length: 101 }, (_, i) => level(100 + i, i + 1)),
          ),
        ],
      ],
    ])('%s', async (_name, units) => {
      await expect(
        setup(units).service.list(player, {}),
      ).rejects.toBeInstanceOf(PersistenceInvariantError);
    });
  });
});
