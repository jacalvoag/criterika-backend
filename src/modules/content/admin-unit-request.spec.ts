import { parseOrderedIds } from '../security/admin-request.js';
import {
  parseAdminUnitQuery,
  parseUnitInput,
  parseUnitUpdate,
} from './admin-unit-request.js';

const ID = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const ID2 = '6b4e927a-b38f-4fc0-9294-d07182930415';

describe('parseUnitInput y parseUnitUpdate', () => {
  it('acepta el cuerpo completo y la corrección parcial', () => {
    expect(parseUnitInput({ nombre: 'U', descripcion: 'D' })).toEqual({
      ok: true,
      value: { nombre: 'U', descripcion: 'D' },
    });
    expect(parseUnitUpdate({ descripcion: 'Solo esto' })).toEqual({
      ok: true,
      value: { descripcion: 'Solo esto' },
    });
  });
  it.each([
    ['falta descripción', { nombre: 'U' }],
    ['campo extra', { nombre: 'U', descripcion: 'D', orden: 1 }],
    ['vacío', {}],
    ['tipo', { nombre: 1, descripcion: 'D' }],
    ['no objeto', 'x'],
    ['nulo', null],
  ])('creación %s: INVALID_REQUEST', (_n, body) => {
    expect(parseUnitInput(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it.each([
    ['nombre en blanco', { nombre: '  ', descripcion: 'D' }],
    ['nombre largo', { nombre: 'a'.repeat(121), descripcion: 'D' }],
    ['descripción larga', { nombre: 'U', descripcion: 'a'.repeat(2001) }],
    ['NUL', { nombre: 'U', descripcion: 'a\0' }],
  ])('creación %s: VALIDATION_FAILED', (_n, body) => {
    expect(parseUnitInput(body)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
  it('la corrección vacía o con campos ajenos es 400', () => {
    expect(parseUnitUpdate({})).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
    expect(parseUnitUpdate({ estado: 'PUBLICADO' })).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
});

describe('parseOrderedIds', () => {
  it('normaliza a minúsculas', () => {
    expect(parseOrderedIds({ idsOrdenados: [ID.toUpperCase(), ID2] })).toEqual({
      ok: true,
      value: [ID, ID2],
    });
  });
  it.each([
    ['sin campo', {}],
    ['campo extra', { idsOrdenados: [ID], x: 1 }],
    ['no arreglo', { idsOrdenados: ID }],
    ['elemento que no es UUID', { idsOrdenados: ['x'] }],
    ['elemento que no es cadena', { idsOrdenados: [1] }],
    ['no objeto', [ID]],
  ])('%s: INVALID_REQUEST', (_n, body) => {
    expect(parseOrderedIds(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it.each([
    ['vacío', { idsOrdenados: [] }],
    [
      'repetidos (aun con otra capitalización)',
      { idsOrdenados: [ID, ID.toUpperCase()] },
    ],
    [
      'más de 100',
      {
        idsOrdenados: Array.from(
          { length: 101 },
          (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        ),
      },
    ],
  ])('%s: VALIDATION_FAILED', (_n, body) => {
    expect(parseOrderedIds(body)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
});

describe('parseAdminUnitQuery', () => {
  it('20 por defecto; límite fuera de rango es 422', () => {
    expect(parseAdminUnitQuery({})).toEqual({
      ok: true,
      value: { limit: 20, cursor: undefined },
    });
    expect(parseAdminUnitQuery({ limit: '100', cursor: 'c' })).toEqual({
      ok: true,
      value: { limit: 100, cursor: 'c' },
    });
    for (const limit of ['0', '101', 'x'])
      expect(parseAdminUnitQuery({ limit })).toEqual({
        ok: false,
        reason: 'VALIDATION_FAILED',
      });
  });
});
