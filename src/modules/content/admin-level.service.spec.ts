import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminLevelService } from './admin-level.service.js';
import { lockLevel } from './admin-level-lock.js';
import type { AdminActivityRecord } from './admin-activity.repository.types.js';
import type { AdminLevelRecord } from './repositories/admin-level.repository.js';

vi.mock('./admin-level-lock.js', () => ({
  lockLevel: vi.fn(),
  lockUnitForLevels: vi.fn(),
}));

const ADMIN = '00000000-0000-4000-8000-000000000001';
const LEVEL = '6b4e927a-b38f-4fc0-9294-d07182930415';
const admin = {
  accountId: ADMIN,
  sessionId: 's',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
  identityConfirmedAt: null,
  permissions: ['ADMIN_MANAGE'],
} as VerifiedAdmin;
const record = (over: Partial<AdminLevelRecord> = {}): AdminLevelRecord => ({
  id: LEVEL,
  unidadId: 'u',
  nombre: 'N',
  tipo: 'NORMAL',
  orden: 1,
  estado: 'BORRADOR',
  version: 1n,
  terminosIds: [],
  revisionNumero: null,
  ...over,
});
const act = (n: number, tipo: string) =>
  ({
    id: `a${n}`,
    nivelId: LEVEL,
    posicion: n,
    tipo,
    instrucciones: 'I',
    contenido: { tipo },
    criterio: { tipo },
    generacion: null,
    generacionAprobadaId: null,
    version: 1n,
  }) as unknown as AdminActivityRecord;
const complete = [
  act(1, 'MEMORAMA'),
  act(2, 'RELACIONAR'),
  act(3, 'PREGUNTAS'),
];
const input = {
  id: LEVEL,
  motivo: 'Motivo suficiente',
  expectedVersion: 1n,
  key: 'k',
  requestId: 'r',
};

function build() {
  const execute = vi.fn();
  const levels = {
    get: vi.fn(),
    published: vi.fn(),
    publishedTerms: vi.fn(),
    publish: vi.fn(),
    setStatus: vi.fn(),
  };
  const activities = { forLevels: vi.fn() };
  levels.published.mockResolvedValue(new Map());
  levels.publishedTerms.mockResolvedValue(new Set());
  levels.get.mockResolvedValue(record());
  activities.forLevels.mockResolvedValue(new Map([[LEVEL, complete]]));
  execute.mockResolvedValue({
    kind: 'done',
    status: 200,
    body: {},
    replayed: false,
  });
  const service = new AdminLevelService({
    reader: {} as never,
    executor: { execute } as never,
    levels: levels as never,
    activities: activities as never,
  });
  const at = new Date('2026-11-29T12:00:00Z');
  const persist = () =>
    execute.mock.calls.at(-1)![1].persist({} as never, () => at);
  return { service, levels, activities, persist };
}
const lock = (estado: AdminLevelRecord['estado'], revision: string | null) =>
  vi.mocked(lockLevel).mockResolvedValue({
    kind: 'locked',
    level: {
      id: LEVEL,
      unidadId: 'u',
      orden: 1,
      tipo: 'NORMAL',
      estado,
      nombre: 'N',
      version: 1n,
      revisionPublicadaId: revision,
      unitStatus: 'BORRADOR',
      unitVersion: 1n,
      unitFixed: false,
    },
  });

describe('AdminLevelService transiciones', () => {
  it.each([
    ['not_found', 'RESOURCE_NOT_FOUND'],
    ['version_conflict', 'VERSION_CONFLICT'],
  ] as const)('el bloqueo %s se rechaza con %s', async (kind, code) => {
    const t = build();
    await t.service.publish(admin, input);
    vi.mocked(lockLevel).mockResolvedValue({ kind });
    await expect(t.persist()).rejects.toMatchObject({ code });
  });
  it('publicar un nivel deshabilitado es conflicto de estado y no escribe', async () => {
    const t = build();
    await t.service.publish(admin, input);
    lock('DESHABILITADO', 'rev');
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(t.levels.publish).not.toHaveBeenCalled();
  });
  it('publicar un nivel publicado sin cambios es conflicto de estado', async () => {
    const t = build();
    await t.service.publish(admin, input);
    lock('PUBLICADO', 'rev');
    t.levels.get.mockResolvedValue(
      record({ estado: 'PUBLICADO', revisionNumero: 1 }),
    );
    t.levels.published.mockResolvedValue(
      new Map([
        [
          LEVEL,
          {
            nombre: 'N',
            terminosIds: [],
            actividades: complete.map((a, i) => ({
              actividadId: a.id,
              posicion: i + 1,
              tipo: a.tipo,
              instrucciones: a.instrucciones,
              contenido: a.contenido,
              criterio: a.criterio,
            })),
          },
        ],
      ]),
    );
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(t.levels.publish).not.toHaveBeenCalled();
  });
  it('publicar reúne todos los errores: composición y términos no publicados', async () => {
    const t = build();
    await t.service.publish(admin, input);
    lock('BORRADOR', null);
    t.levels.get.mockResolvedValue(record({ terminosIds: ['t1', 't2'] }));
    t.levels.publishedTerms.mockResolvedValue(new Set(['t1']));
    t.activities.forLevels.mockResolvedValue(
      new Map([[LEVEL, [act(1, 'MEMORAMA')]]]),
    );
    await expect(t.persist()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [
        expect.objectContaining({ code: 'TOO_FEW_ACTIVITIES' }),
        expect.objectContaining({
          code: 'TERM_NOT_PUBLISHED',
          path: 'terminosIds/t2',
        }),
      ],
    });
    expect(t.levels.publish).not.toHaveBeenCalled();
  });
  it('publicar válido crea la revisión con las actividades renumeradas', async () => {
    const t = build();
    await t.service.publish(admin, input);
    lock('BORRADOR', null);
    t.levels.publish.mockResolvedValue(
      record({ estado: 'PUBLICADO', revisionNumero: 1 }),
    );
    const out = await t.persist();
    expect(out).toMatchObject({
      status: 200,
      body: { estado: 'PUBLICADO', revisionPublicada: 1 },
    });
    expect(
      t.levels.publish.mock.calls[0]![2].map(
        (a: { posicion: number }) => a.posicion,
      ),
    ).toEqual([1, 2, 3]);
  });
  it.each([
    ['disable', 'BORRADOR', 'rev'],
    ['disable', 'DESHABILITADO', 'rev'],
    ['enable', 'PUBLICADO', 'rev'],
    ['enable', 'DESHABILITADO', null],
    ['enable', 'BORRADOR', null],
  ] as const)(
    '%s desde %s (revisión %s) es conflicto de estado',
    async (action, estado, rev) => {
      const t = build();
      await t.service[action](admin, input);
      lock(estado, rev);
      await expect(t.persist()).rejects.toMatchObject({
        code: 'STATE_CONFLICT',
      });
      expect(t.levels.setStatus).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['disable', 'PUBLICADO', 'DESHABILITADO'],
    ['enable', 'DESHABILITADO', 'PUBLICADO'],
  ] as const)('%s válido pasa a %s', async (action, estado, next) => {
    const t = build();
    await t.service[action](admin, input);
    lock(estado, 'rev');
    t.levels.setStatus.mockResolvedValue(record({ estado: next }));
    expect(await t.persist()).toMatchObject({
      status: 200,
      body: { estado: next },
    });
    expect(t.levels.setStatus).toHaveBeenCalledWith(
      expect.anything(),
      LEVEL,
      next,
    );
  });
});
