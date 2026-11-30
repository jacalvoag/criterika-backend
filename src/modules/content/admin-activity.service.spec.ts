import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { AdminActivityRecord } from './admin-activity.repository.types.js';
import { AdminActivityService } from './admin-activity.service.js';
import { boardFingerprint } from './board-fingerprint.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const ID = '7c5fa38b-c490-4ad1-85a5-e8928a041526';
const GEN = '8d60b49c-d5a1-4be2-96b6-f9a39b152637';
const admin = {
  accountId: ADMIN,
  sessionId: 's',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
  identityConfirmedAt: null,
  permissions: ['ADMIN_MANAGE'],
} as VerifiedAdmin;
const w = (n: number, palabra: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  palabra,
  pista: 'p',
});
const sopa = {
  tipo: 'SOPA_LETRAS' as const,
  palabras: [w(1, 'Ética'), w(2, 'Norma'), w(3, 'Ley')],
  tablero: { filas: 8, columnas: 8 },
};
const record = (over: Partial<AdminActivityRecord> = {}) =>
  ({
    id: ID,
    nivelId: 'n',
    posicion: 1,
    tipo: 'SOPA_LETRAS',
    instrucciones: 'I',
    contenido: sopa,
    criterio: { tipo: 'SOPA_LETRAS' },
    generacionAprobadaId: null,
    generacion: null,
    version: 3n,
    ...over,
  }) as unknown as AdminActivityRecord;
const input = { id: ID, expectedVersion: 3n, key: 'k', requestId: 'r' };

function build() {
  const execute = vi.fn();
  const activities = {
    lock: vi.fn(),
    get: vi.fn(),
    insertGeneration: vi.fn(),
    bumpLevel: vi.fn(),
    generation: vi.fn(),
    approve: vi.fn(),
  };
  execute.mockResolvedValue({
    kind: 'done',
    status: 200,
    body: {},
    replayed: false,
  });
  let calls = 0;
  const service = new AdminActivityService({
    reader: {} as never,
    executor: { execute } as never,
    activities: activities as never,
    random: () => (calls++ % 997) / 997,
  });
  const at = new Date('2026-11-29T12:00:00Z');
  const persist = () =>
    execute.mock.calls.at(-1)![1].persist({} as never, () => at);
  return { service, activities, persist };
}
const locked = (activity: AdminActivityRecord) => ({
  kind: 'locked',
  activity,
});
const generated = (huella: Buffer, aprobada = false) =>
  record({
    version: 4n,
    generacion: {
      id: GEN,
      actividadId: ID,
      tipo: 'SOPA_LETRAS',
      distribucion: {
        filas: 8,
        columnas: 8,
        cuadricula: ['A'],
        ubicaciones: [],
      },
      generadaEn: new Date('2026-11-29T12:00:00Z'),
      aprobada,
      huella,
    },
  });

describe('AdminActivityService generación de tableros', () => {
  it.each([
    ['not_found', 'RESOURCE_NOT_FOUND'],
    ['version_conflict', 'VERSION_CONFLICT'],
  ] as const)('el bloqueo %s se rechaza con %s', async (kind, code) => {
    const t = build();
    await t.service.generate(admin, input);
    t.activities.lock.mockResolvedValue({ kind });
    await expect(t.persist()).rejects.toMatchObject({ code });
    expect(t.activities.insertGeneration).not.toHaveBeenCalled();
  });
  it('una actividad sin tablero no se genera', async () => {
    const t = build();
    await t.service.generate(admin, input);
    t.activities.lock.mockResolvedValue(
      locked(
        record({ tipo: 'MEMORAMA', contenido: { tipo: 'MEMORAMA' } as never }),
      ),
    );
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });
  it('sin distribución posible: 422 BOARD_NOT_GENERATABLE o equivalente y sin escribir', async () => {
    const t = build();
    await t.service.generate(admin, input);
    t.activities.lock.mockResolvedValue(
      locked(
        record({
          contenido: {
            ...sopa,
            palabras: [w(1, 'AAAAAAAAAAAA'), w(2, 'BBB')],
            tablero: { filas: 4, columnas: 4 },
          },
        }),
      ),
    );
    await expect(t.persist()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ path: 'contenido' })],
    });
    expect(t.activities.insertGeneration).not.toHaveBeenCalled();
    expect(t.activities.bumpLevel).not.toHaveBeenCalled();
  });
  it('generación válida: guarda con la versión y la huella, sube el nivel y responde con la versión nueva', async () => {
    const t = build();
    await t.service.generate(admin, input);
    t.activities.lock.mockResolvedValue(locked(record()));
    t.activities.get.mockResolvedValue(generated(boardFingerprint(sopa)));
    const out = await t.persist();
    expect(out).toMatchObject({
      status: 201,
      body: { id: GEN, actividadId: ID, aprobada: false, versionActividad: 4 },
    });
    expect(t.activities.insertGeneration).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      3n,
      expect.objectContaining({ tipo: 'SOPA_LETRAS' }),
      boardFingerprint(sopa),
    );
    expect(t.activities.bumpLevel).toHaveBeenCalledTimes(1);
  });
});

describe('AdminActivityService aprobación de tableros', () => {
  const approving = async (
    activity: AdminActivityRecord,
    generation: unknown,
  ) => {
    const t = build();
    await t.service.approve(admin, { ...input, generationId: GEN });
    t.activities.lock.mockResolvedValue(locked(activity));
    t.activities.generation.mockResolvedValue(generation);
    return t;
  };
  it('generación desconocida: 422 GENERATION_UNKNOWN', async () => {
    const t = await approving(record(), null);
    await expect(t.persist()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ code: 'GENERATION_UNKNOWN' })],
    });
    expect(t.activities.approve).not.toHaveBeenCalled();
  });
  it('generación de otras palabras: conflicto de estado', async () => {
    const t = await approving(record(), { huella: Buffer.alloc(32) });
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(t.activities.approve).not.toHaveBeenCalled();
  });
  it('ya aprobada: conflicto de estado', async () => {
    const t = await approving(record({ generacionAprobadaId: GEN }), {
      huella: boardFingerprint(sopa),
    });
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });
  it('una actividad sin tablero no se aprueba', async () => {
    const t = await approving(
      record({ tipo: 'MEMORAMA', contenido: { tipo: 'MEMORAMA' } as never }),
      null,
    );
    await expect(t.persist()).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });
  it('aprobación válida: aprueba, sube el nivel y devuelve la actividad con la generación aprobada', async () => {
    const t = await approving(record(), { huella: boardFingerprint(sopa) });
    t.activities.get.mockResolvedValue(generated(boardFingerprint(sopa), true));
    const out = await t.persist();
    expect(out).toMatchObject({
      status: 200,
      body: { id: ID, version: 4, generacion: { id: GEN, aprobada: true } },
    });
    expect(t.activities.approve).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      GEN,
    );
    expect(t.activities.bumpLevel).toHaveBeenCalledTimes(1);
  });
});
