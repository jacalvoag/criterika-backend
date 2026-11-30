import type { AdminActivityRecord } from './admin-activity.repository.types.js';
import type { ActivityContent } from './admin-activity-content.js';
import {
  boardIsApproved,
  boardIsCurrent,
  hasUnpublishedChanges,
  levelEtag,
  levelPublicationErrors,
  projectAdminLevel,
  revisionActivities,
  toVersion,
} from './admin-level-view.js';
import { boardFingerprint } from './board-fingerprint.js';
import type {
  AdminLevelRecord,
  PublishedLevel,
} from './repositories/admin-level.repository.js';

const w = (n: number, palabra: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  palabra,
  pista: `Pista ${palabra}`,
});
const sopa = (words = [w(1, 'Ética'), w(2, 'Norma')]) =>
  ({
    tipo: 'SOPA_LETRAS',
    palabras: words,
    tablero: { filas: 8, columnas: 8 },
  }) as Extract<ActivityContent, { tipo: 'SOPA_LETRAS' }>;
const distribution = {
  filas: 8,
  columnas: 8,
  cuadricula: ['AAAAAAAA'],
  ubicaciones: [],
};
const activity = (
  id: string,
  tipo: string,
  extra: Partial<AdminActivityRecord> = {},
) =>
  ({
    id,
    nivelId: 'n',
    posicion: 1,
    tipo,
    instrucciones: 'I',
    contenido: { tipo },
    criterio: { tipo },
    generacionAprobadaId: null,
    generacion: null,
    version: 1n,
    ...extra,
  }) as unknown as AdminActivityRecord;
const board = (
  approved: boolean,
  content = sopa(),
  stale = false,
): AdminActivityRecord =>
  activity('a-board', 'SOPA_LETRAS', {
    contenido: content,
    generacion: {
      id: 'g1',
      actividadId: 'a-board',
      tipo: 'SOPA_LETRAS',
      distribucion: distribution,
      generadaEn: new Date('2026-01-01T00:00:00Z'),
      aprobada: approved,
      huella: stale ? Buffer.alloc(32) : boardFingerprint(content),
    },
  });
const level: AdminLevelRecord = {
  id: 'l1',
  unidadId: 'u1',
  nombre: 'Nivel',
  tipo: 'NORMAL',
  orden: 1,
  estado: 'BORRADOR',
  version: 3n,
  terminosIds: ['t1'],
  revisionNumero: null,
};

describe('vigencia del tablero', () => {
  it('es vigente solo si la huella coincide con las palabras y el tamaño', () => {
    expect(boardIsCurrent(board(true))).toBe(true);
    expect(boardIsCurrent(board(true, sopa(), true))).toBe(false);
    expect(boardIsCurrent(activity('x', 'MEMORAMA'))).toBe(false);
  });
  it('la aprobación solo cuenta mientras el tablero es vigente', () => {
    expect(boardIsApproved(board(true))).toBe(true);
    expect(boardIsApproved(board(false))).toBe(false);
    expect(boardIsApproved(board(true, sopa(), true))).toBe(false);
  });
  it('la huella ignora pistas y orden de palabras, y cambia con palabras o tamaño', () => {
    const base = boardFingerprint(sopa());
    const clue = sopa([w(1, 'Ética'), { ...w(2, 'Norma'), pista: 'Otra' }]);
    const reversed = sopa([w(2, 'Norma'), w(1, 'Ética')]);
    expect(boardFingerprint(clue).equals(base)).toBe(true);
    expect(boardFingerprint(reversed).equals(base)).toBe(true);
    expect(
      boardFingerprint(sopa([w(1, 'Ética'), w(2, 'Moral')])).equals(base),
    ).toBe(false);
    const resized = sopa();
    resized.tablero = { filas: 9, columnas: 8 };
    expect(boardFingerprint(resized).equals(base)).toBe(false);
  });
});

describe('errores de publicación', () => {
  const plain = (n: number, tipo: string) => activity(`a${n}`, tipo);
  it('sin reglas incumplidas no hay errores', () => {
    expect(
      levelPublicationErrors([
        plain(1, 'MEMORAMA'),
        plain(2, 'PREGUNTAS'),
        board(true),
      ]),
    ).toEqual([]);
  });
  it('un error por regla: pocas actividades, muchas, demasiadas de un tipo y tablero sin aprobar', () => {
    const few = levelPublicationErrors([plain(1, 'MEMORAMA')]);
    expect(few.map((e) => e.code)).toEqual(['TOO_FEW_ACTIVITIES']);
    const many = levelPublicationErrors(
      Array.from({ length: 7 }, (_v, i) =>
        plain(i, ['MEMORAMA', 'RELACIONAR', 'PREGUNTAS'][i % 3]!),
      ),
    );
    expect(many.map((e) => e.code)).toContain('TOO_MANY_ACTIVITIES');
    const same = levelPublicationErrors([
      plain(1, 'MEMORAMA'),
      plain(2, 'MEMORAMA'),
      plain(3, 'MEMORAMA'),
    ]);
    expect(same.map((e) => e.code)).toEqual(['TOO_MANY_OF_TYPE']);
    const pending = levelPublicationErrors([
      plain(1, 'MEMORAMA'),
      plain(2, 'PREGUNTAS'),
      board(false),
    ]);
    expect(pending).toEqual([
      expect.objectContaining({
        path: 'actividadesBorrador/a-board',
        code: 'BOARD_NOT_APPROVED',
      }),
    ]);
  });
});

describe('revisión y cambios sin publicar', () => {
  const drafts = [activity('a1', 'MEMORAMA'), board(true)];
  const frozen = (): PublishedLevel => ({
    nombre: 'Nivel',
    terminosIds: ['t1'],
    actividades: revisionActivities(drafts).map((a) => ({
      actividadId: a.id,
      posicion: a.posicion,
      tipo: a.tipo,
      instrucciones: a.instrucciones,
      contenido: a.contenido,
      criterio: a.criterio,
    })),
  });
  it('los tableros llevan su distribución en la revisión y las posiciones se renumeran', () => {
    const rows = revisionActivities(drafts);
    expect(rows.map((r) => r.posicion)).toEqual([1, 2]);
    expect(rows[1]!.contenido).toMatchObject({ distribucion: distribution });
    expect(rows[0]!.contenido).not.toHaveProperty('distribucion');
  });
  it('nunca publicado: todo está pendiente', () => {
    expect(hasUnpublishedChanges(level, drafts, undefined)).toBe(true);
  });
  it('igual a lo congelado: sin cambios, aunque cambie el orden de las claves', () => {
    expect(hasUnpublishedChanges(level, drafts, frozen())).toBe(false);
    const reordered = frozen();
    reordered.actividades = reordered.actividades.map((a) => ({
      criterio: a.criterio,
      contenido: a.contenido,
      instrucciones: a.instrucciones,
      tipo: a.tipo,
      posicion: a.posicion,
      actividadId: a.actividadId,
    }));
    expect(hasUnpublishedChanges(level, drafts, reordered)).toBe(false);
  });
  it.each([
    ['nombre', (p: PublishedLevel) => ({ ...p, nombre: 'Otro' })],
    ['términos', (p: PublishedLevel) => ({ ...p, terminosIds: [] })],
    [
      'instrucciones',
      (p: PublishedLevel) => ({
        ...p,
        actividades: [
          { ...p.actividades[0]!, instrucciones: 'X' },
          p.actividades[1]!,
        ],
      }),
    ],
    [
      'actividad retirada',
      (p: PublishedLevel) => ({ ...p, actividades: [p.actividades[0]!] }),
    ],
  ])('detecta cambios en %s', (_n, change) => {
    expect(hasUnpublishedChanges(level, drafts, change(frozen()))).toBe(true);
  });
});

describe('proyección', () => {
  it('versión como número, etag fuerte y rechazo de versiones no representables', () => {
    expect(toVersion(5n)).toBe(5);
    expect(() => toVersion(2n ** 60n)).toThrow();
    expect(levelEtag(7n)).toBe('"v7"');
    expect(levelEtag(7)).toBe('"v7"');
  });
  it('el nivel muestra las soluciones del borrador y la revisión publicada', () => {
    const view = projectAdminLevel(
      { ...level, estado: 'PUBLICADO', revisionNumero: 2 },
      [board(true)],
      undefined,
    );
    expect(view).toMatchObject({
      id: 'l1',
      version: 3,
      revisionPublicada: 2,
      tieneCambiosSinPublicar: true,
    });
    expect(view.actividadesBorrador[0]!.generacion).toMatchObject({
      id: 'g1',
      aprobada: true,
      filas: 8,
    });
  });
  it('un tablero desactualizado no se muestra como generación del contenido actual', () => {
    const view = projectAdminLevel(
      level,
      [board(true, sopa(), true)],
      undefined,
    );
    expect(view.actividadesBorrador[0]!.generacion).toBeNull();
  });
});
