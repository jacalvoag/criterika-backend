import { PersistenceInvariantError } from '../../database/persistence-values.js';
import {
  projectAdminUnit,
  PROGRESSION_WARNING,
  publicationErrors,
  unitEtag,
  unitWarnings,
} from './admin-unit-view.js';
import type {
  AdminUnitRecord,
  UnitFacts,
} from './repositories/admin-unit.repository.js';

const unit = (over: Partial<AdminUnitRecord> = {}): AdminUnitRecord => ({
  id: 'u1',
  nombre: 'N',
  descripcion: 'D',
  orden: 2,
  estado: 'BORRADOR',
  estructuraFijada: false,
  version: 3n,
  cartaId: 'c1',
  nivelesIds: ['l1', 'l2'],
  ...over,
});
const complete: UnitFacts = {
  levels: [
    { id: 'l1', orden: 1, tipo: 'NORMAL', estado: 'PUBLICADO' },
    { id: 'l2', orden: 2, tipo: 'FINAL_UNIDAD', estado: 'PUBLICADO' },
  ],
  card: { id: 'c1', unidadId: 'u1', estado: 'PUBLICADO' },
};

describe('unitWarnings y publicationErrors', () => {
  it('una unidad completa no tiene errores de publicación ni advertencias al estar publicada', () => {
    expect(publicationErrors(unit(), complete)).toEqual([]);
    expect(unitWarnings(unit({ estado: 'PUBLICADO' }), complete, 5)).toEqual(
      [],
    );
    expect(unitWarnings(unit(), complete, null)).toEqual([]);
  });
  it('una unidad vacía explica qué falta, sin repetir mensajes', () => {
    const facts: UnitFacts = { levels: [], card: null };
    expect(unitWarnings(unit({ cartaId: null }), facts, null)).toEqual([
      'La unidad no tiene niveles.',
      'La unidad necesita exactamente un nivel final.',
      'Falta la carta de la unidad.',
    ]);
    expect(publicationErrors(unit({ cartaId: null }), facts)).toEqual([
      {
        path: 'unidad',
        code: 'NO_LEVELS',
        message: 'La unidad no tiene niveles.',
      },
      {
        path: 'unidad',
        code: 'FINAL_LEVEL_COUNT',
        message: 'La unidad necesita exactamente un nivel final.',
      },
      {
        path: 'unidad',
        code: 'MISSING_CARD',
        message: 'Falta la carta de la unidad.',
      },
    ]);
  });
  it('varios niveles sin publicar dan una advertencia y un error por nivel', () => {
    const facts: UnitFacts = {
      ...complete,
      levels: complete.levels.map((l) => ({
        ...l,
        estado: 'BORRADOR' as const,
      })),
    };
    expect(unitWarnings(unit(), facts, null)).toEqual([
      'Todos los niveles de la unidad deben estar publicados.',
    ]);
    expect(publicationErrors(unit(), facts).map((e) => e.path)).toEqual([
      'nivelesIds/l1',
      'nivelesIds/l2',
    ]);
  });
  it('la carta ajena o sin publicar se señala', () => {
    expect(
      publicationErrors(unit(), {
        ...complete,
        card: { id: 'c1', unidadId: 'otra', estado: 'PUBLICADO' },
      }).map((e) => e.code),
    ).toEqual(['CARD_NOT_OWN']);
    expect(
      publicationErrors(unit(), {
        ...complete,
        card: { id: 'c1', unidadId: 'u1', estado: 'BORRADOR' },
      }).map((e) => e.code),
    ).toEqual(['CARD_NOT_PUBLISHED']);
  });
  it('deshabilitada con unidades publicadas después: advertencia de bloqueo de progresión', () => {
    const disabled = unit({ estado: 'DESHABILITADO', orden: 2 });
    expect(unitWarnings(disabled, complete, 3)).toEqual([PROGRESSION_WARNING]);
    expect(unitWarnings(disabled, complete, 2)).toEqual([]);
    expect(unitWarnings(disabled, complete, null)).toEqual([]);
  });
  it('los mensajes caben en el contrato (300 caracteres, 20 elementos)', () => {
    const facts: UnitFacts = { levels: [], card: null };
    const all = unitWarnings(
      unit({ estado: 'DESHABILITADO', cartaId: null }),
      facts,
      9,
    );
    expect(all.length).toBeLessThanOrEqual(20);
    for (const m of all) expect(m.length).toBeLessThanOrEqual(300);
  });
});

describe('projectAdminUnit', () => {
  it('proyecta la forma del contrato con la versión como número', () => {
    expect(projectAdminUnit(unit(), ['a'])).toEqual({
      id: 'u1',
      nombre: 'N',
      descripcion: 'D',
      orden: 2,
      estado: 'BORRADOR',
      estructuraFijada: false,
      cartaId: 'c1',
      nivelesIds: ['l1', 'l2'],
      advertencias: ['a'],
      version: 3,
    });
    expect(unitEtag(3)).toBe('"v3"');
  });
  it('una versión que no cabe en un número es un fallo de invariante', () => {
    expect(() => projectAdminUnit(unit({ version: 2n ** 60n }), [])).toThrow(
      PersistenceInvariantError,
    );
  });
});
