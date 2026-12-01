import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminCardService } from './admin-card.service.js';
import { lockUnitForLevels } from './admin-level-lock.js';
import type { AdminCardRecord } from './repositories/admin-card.repository.js';

vi.mock('./admin-level-lock.js', () => ({
  lockUnitForLevels: vi.fn(),
  lockLevel: vi.fn(),
}));

const ADMIN = '00000000-0000-4000-8000-000000000001';
const UNIT = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const CARD = '6b4e927a-b38f-4fc0-9294-d07182930415';
const m = (n: number) => `00000000-0000-4000-8000-00000000050${n}`;
const admin = {
  accountId: ADMIN,
  sessionId: 's',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
  identityConfirmedAt: null,
  permissions: ['ADMIN_MANAGE'],
} as VerifiedAdmin;
const card = (over: Partial<AdminCardRecord> = {}): AdminCardRecord => ({
  id: CARD,
  unidadId: UNIT,
  nombre: 'N',
  descripcion: 'D',
  estado: 'BORRADOR',
  imagenBase: m(1),
  publicado: { nombre: null, descripcion: null, imagenBase: null },
  etapas: [1, 2, 3].map((n) => ({
    numero: n as 1 | 2 | 3,
    imagen: m(n + 1),
    imagenPublicada: null,
    habilitada: true,
  })),
  version: 1n,
  ...over,
});
const base = { key: 'k', requestId: 'r' };
const transition = {
  ...base,
  id: CARD,
  motivo: 'Motivo suficiente',
  expectedVersion: 1n,
};
const goodMedia = (ids: readonly string[]) =>
  new Map(
    ids.map((id) => [
      id,
      {
        uso: id === m(1) ? 'CARTA_BASE' : 'EVOLUCION',
        estado: 'ACTIVO',
        tipo: 'image/png',
      },
    ]),
  );

function build() {
  const execute = vi.fn();
  const cards = {
    lock: vi.fn(),
    lockOfUnit: vi.fn(),
    media: vi.fn(),
    create: vi.fn(),
    saveDraft: vi.fn(),
    publish: vi.fn(),
    setStatus: vi.fn(),
    setStage: vi.fn(),
    bumpUnit: vi.fn(),
  };
  cards.media.mockImplementation(async (_tx, ids) => goodMedia(ids));
  execute.mockResolvedValue({
    kind: 'done',
    status: 200,
    body: {},
    replayed: false,
  });
  const service = new AdminCardService({
    reader: {} as never,
    executor: { execute } as never,
    cards: cards as never,
  });
  const at = new Date('2026-11-29T12:00:00Z');
  const persist = () =>
    execute.mock.calls.at(-1)![1].persist({} as never, () => at);
  const op = () => execute.mock.calls.at(-1)![1];
  return { service, cards, persist, op };
}
const locked = (c: AdminCardRecord, unitFixed = false) => ({
  kind: 'locked',
  card: c,
  unitFixed,
});

describe('AdminCardService guardar', () => {
  const fields = { nombre: 'N', descripcion: 'D' };
  const send = (t: ReturnType<typeof build>, f = fields) =>
    t.service.save(admin, {
      ...base,
      unitId: UNIT,
      fields: f,
      expectedVersion: 1n,
    });
  it.each([
    ['not_found', 'RESOURCE_NOT_FOUND'],
    ['version_conflict', 'VERSION_CONFLICT'],
  ] as const)(
    'el bloqueo de la unidad %s se rechaza con %s',
    async (kind, code) => {
      const t = build();
      await send(t);
      vi.mocked(lockUnitForLevels).mockResolvedValue({ kind } as never);
      await expect(t.persist()).rejects.toMatchObject({ code });
      expect(t.cards.create).not.toHaveBeenCalled();
    },
  );
  it('sin carta la crea, sube la unidad y la ruta y el método son los del contrato', async () => {
    const t = build();
    await send(t);
    vi.mocked(lockUnitForLevels).mockResolvedValue({
      kind: 'locked',
      estado: 'BORRADOR',
      fijada: false,
    } as never);
    t.cards.lockOfUnit.mockResolvedValue(null);
    t.cards.create.mockResolvedValue({ kind: 'saved', card: card() });
    expect(await t.persist()).toMatchObject({
      status: 200,
      body: { id: CARD, estado: 'BORRADOR' },
    });
    expect(t.cards.bumpUnit).toHaveBeenCalledWith(expect.anything(), UNIT);
    expect(t.op()).toMatchObject({
      method: 'PUT',
      route: `/api/v1/admin/units/${UNIT}/card`,
    });
  });
  it('crear en una unidad con estructura fijada es STRUCTURE_LOCKED y no sube la unidad', async () => {
    const t = build();
    await send(t);
    vi.mocked(lockUnitForLevels).mockResolvedValue({
      kind: 'locked',
      estado: 'BORRADOR',
      fijada: true,
    } as never);
    t.cards.lockOfUnit.mockResolvedValue(null);
    t.cards.create.mockResolvedValue({ kind: 'locked' });
    await expect(t.persist()).rejects.toMatchObject({
      code: 'STRUCTURE_LOCKED',
    });
    expect(t.cards.bumpUnit).not.toHaveBeenCalled();
  });
  it('con carta existente conserva lo omitido y reemplaza las etapas indicadas', async () => {
    const t = build();
    await send(t, {
      ...fields,
      evoluciones: [{ etapa: 2, imagen: m(4) }],
    } as never);
    vi.mocked(lockUnitForLevels).mockResolvedValue({
      kind: 'locked',
      estado: 'BORRADOR',
      fijada: false,
    } as never);
    t.cards.lockOfUnit.mockResolvedValue(card());
    t.cards.saveDraft.mockResolvedValue(card({ version: 2n }));
    await t.persist();
    const [, id, data] = t.cards.saveDraft.mock.calls[0]!;
    expect(id).toBe(CARD);
    expect(data.imagenBase).toBe(m(1));
    expect([...data.etapas]).toEqual([
      [1, null],
      [2, m(4)],
      [3, null],
    ]);
  });
  it('imágenes inválidas: 422 con las rutas y sin escribir', async () => {
    const t = build();
    await send(t, { ...fields, imagenBase: m(7) } as never);
    vi.mocked(lockUnitForLevels).mockResolvedValue({
      kind: 'locked',
      estado: 'BORRADOR',
      fijada: false,
    } as never);
    t.cards.lockOfUnit.mockResolvedValue(null);
    t.cards.media.mockResolvedValue(new Map());
    await expect(t.persist()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [
        expect.objectContaining({
          path: 'imagenBaseMediaId',
          code: 'MEDIA_NOT_FOUND',
        }),
      ],
    });
    expect(t.cards.create).not.toHaveBeenCalled();
    expect(t.cards.bumpUnit).not.toHaveBeenCalled();
  });
});

describe('AdminCardService transiciones', () => {
  it.each([
    ['not_found', 'RESOURCE_NOT_FOUND'],
    ['version_conflict', 'VERSION_CONFLICT'],
  ] as const)('el bloqueo %s se rechaza con %s', async (kind, code) => {
    const t = build();
    await t.service.publish(admin, transition);
    t.cards.lock.mockResolvedValue({ kind });
    await expect(t.persist()).rejects.toMatchObject({ code });
  });
  it.each([
    ['publish', 'DESHABILITADO'],
    ['disable', 'BORRADOR'],
    ['disable', 'DESHABILITADO'],
    ['enable', 'BORRADOR'],
    ['enable', 'PUBLICADO'],
  ] as const)('%s desde %s es conflicto de estado', async (action, estado) => {
    const t = build();
    await t.service[action](admin, transition);
    t.cards.lock.mockResolvedValue(locked(card({ estado })));
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(t.cards.publish).not.toHaveBeenCalled();
    expect(t.cards.setStatus).not.toHaveBeenCalled();
    expect(t.cards.bumpUnit).not.toHaveBeenCalled();
  });
  it('habilitar una carta que nunca se publicó es conflicto de estado', async () => {
    const t = build();
    await t.service.enable(admin, transition);
    t.cards.lock.mockResolvedValue(locked(card({ estado: 'DESHABILITADO' })));
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });
  it('publicar una carta publicada sin cambios es conflicto de estado', async () => {
    const t = build();
    await t.service.publish(admin, transition);
    const c = card({ estado: 'PUBLICADO' });
    c.publicado = { nombre: 'N', descripcion: 'D', imagenBase: m(1) };
    c.etapas.forEach((e) => (e.imagenPublicada = e.imagen));
    t.cards.lock.mockResolvedValue(locked(c));
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });
  it('publicar reúne las reglas y las imágenes retiradas en un solo 422', async () => {
    const t = build();
    await t.service.publish(admin, transition);
    t.cards.lock.mockResolvedValue(locked(card({ imagenBase: null })));
    t.cards.media.mockResolvedValue(new Map());
    await expect(t.persist()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: expect.arrayContaining([
        expect.objectContaining({ code: 'MISSING_BASE_IMAGE' }),
        expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }),
      ]),
    });
    expect(t.cards.publish).not.toHaveBeenCalled();
  });
  it.each([
    ['publish', 'BORRADOR', 'PUBLICADO'],
    ['disable', 'PUBLICADO', 'DESHABILITADO'],
    ['enable', 'DESHABILITADO', 'PUBLICADO'],
  ] as const)(
    '%s válido sube la unidad y responde con la carta',
    async (action, estado, next) => {
      const t = build();
      await t.service[action](admin, transition);
      const c = card({ estado });
      c.publicado.nombre = 'N';
      t.cards.lock.mockResolvedValue(locked(c));
      const after = card({ estado: next, version: 2n });
      t.cards.publish.mockResolvedValue(after);
      t.cards.setStatus.mockResolvedValue(after);
      expect(await t.persist()).toMatchObject({
        status: 200,
        body: { estado: next, version: 2 },
      });
      expect(t.cards.bumpUnit).toHaveBeenCalledWith(expect.anything(), UNIT);
    },
  );
});

describe('AdminCardService etapas', () => {
  const stage = { ...transition, stage: 2 };
  it.each([
    ['disableStage', false, 'disable'],
    ['enableStage', true, 'enable'],
  ] as const)(
    '%s cambia solo la etapa pedida',
    async (method, enabled, word) => {
      const t = build();
      await t.service[method](admin, stage);
      const c = card();
      c.etapas[1]!.habilitada = !enabled;
      t.cards.lock.mockResolvedValue(locked(c));
      t.cards.setStage.mockResolvedValue(card({ version: 2n }));
      await t.persist();
      expect(t.cards.setStage).toHaveBeenCalledWith(
        expect.anything(),
        CARD,
        2,
        enabled,
      );
      expect(t.cards.bumpUnit).not.toHaveBeenCalled();
      expect(t.op().route).toBe(
        `/api/v1/admin/cards/${CARD}/evolutions/2/${word}`,
      );
    },
  );
  it.each([
    ['disableStage', false],
    ['enableStage', true],
  ] as const)(
    '%s con la etapa ya en ese estado es conflicto',
    async (method, already) => {
      const t = build();
      await t.service[method](admin, stage);
      const c = card();
      c.etapas[1]!.habilitada = already;
      t.cards.lock.mockResolvedValue(locked(c));
      await expect(t.persist()).rejects.toMatchObject({
        code: 'STATE_CONFLICT',
      });
      expect(t.cards.setStage).not.toHaveBeenCalled();
    },
  );
});
