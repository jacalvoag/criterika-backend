import { parseLevelInput, parseLevelUpdate } from './admin-level-request.js';

const ID = '5A3D816F-A27E-4EBF-8183-CF6071829304';

describe('parseLevelInput', () => {
  it('acepta nombre y tipo', () => {
    expect(parseLevelInput({ nombre: 'Primero', tipo: 'NORMAL' })).toEqual({
      ok: true,
      value: { nombre: 'Primero', tipo: 'NORMAL' },
    });
    expect(parseLevelInput({ nombre: 'F', tipo: 'FINAL_UNIDAD' }).ok).toBe(
      true,
    );
  });
  it.each([
    ['no objeto', 'x'],
    ['arreglo', []],
    ['nulo', null],
    ['vacío', {}],
    ['sin tipo', { nombre: 'N' }],
    ['sin nombre', { tipo: 'NORMAL' }],
    ['campo extra', { nombre: 'N', tipo: 'NORMAL', x: 1 }],
    ['terminos en creación', { nombre: 'N', tipo: 'NORMAL', terminosIds: [] }],
    ['nombre no cadena', { nombre: 1, tipo: 'NORMAL' }],
    ['tipo no cadena', { nombre: 'N', tipo: 1 }],
  ])('forma incorrecta (%s) es 400', (_n, body) => {
    expect(parseLevelInput(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it.each([
    ['nombre en blanco', { nombre: '  ', tipo: 'NORMAL' }],
    ['nombre con nulo', { nombre: 'a\0b', tipo: 'NORMAL' }],
    ['nombre largo', { nombre: 'a'.repeat(121), tipo: 'NORMAL' }],
    ['tipo desconocido', { nombre: 'N', tipo: 'EXTRA' }],
  ])('regla incumplida (%s) es 422', (_n, body) => {
    expect(parseLevelInput(body)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
  it('cuenta puntos de código, no unidades UTF-16', () => {
    expect(
      parseLevelInput({ nombre: '😀'.repeat(120), tipo: 'NORMAL' }).ok,
    ).toBe(true);
  });
});

describe('parseLevelUpdate', () => {
  it('acepta cualquier subconjunto y normaliza los identificadores', () => {
    expect(parseLevelUpdate({ nombre: 'X' })).toEqual({
      ok: true,
      value: { nombre: 'X' },
    });
    expect(parseLevelUpdate({ terminosIds: [ID] })).toEqual({
      ok: true,
      value: { terminosIds: [ID.toLowerCase()] },
    });
    expect(parseLevelUpdate({ terminosIds: [] }).ok).toBe(true);
    expect(parseLevelUpdate({ tipo: 'NORMAL', nombre: 'X' }).ok).toBe(true);
  });
  it.each([
    ['vacío', {}],
    ['campo extra', { nombre: 'X', orden: 1 }],
    ['terminos no arreglo', { terminosIds: 'x' }],
    ['término no uuid', { terminosIds: ['x'] }],
    ['término no cadena', { terminosIds: [1] }],
  ])('forma incorrecta (%s) es 400', (_n, body) => {
    expect(parseLevelUpdate(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it('términos repetidos o más de 100 es 422', () => {
    expect(parseLevelUpdate({ terminosIds: [ID, ID.toLowerCase()] })).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
    const many = Array.from(
      { length: 101 },
      (_v, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(parseLevelUpdate({ terminosIds: many })).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
});
