import { parseCardInput } from './admin-card-request.js';

const A = '5A3D816F-A27E-4EBF-8183-CF6071829304';
const B = '6b4e927a-b38f-4fc0-9294-d07182930415';
const base = { nombre: 'Carta', descripcion: 'Descripción' };

describe('parseCardInput', () => {
  it('acepta solo texto y deja las imágenes sin definir', () => {
    expect(parseCardInput(base)).toEqual({ ok: true, value: base });
  });
  it('normaliza identificadores y distingue omitir de null', () => {
    expect(
      parseCardInput({
        ...base,
        imagenBaseMediaId: A,
        evoluciones: [{ etapa: 2, imagenMediaId: B }],
      }),
    ).toEqual({
      ok: true,
      value: {
        ...base,
        imagenBase: A.toLowerCase(),
        evoluciones: [{ etapa: 2, imagen: B }],
      },
    });
    expect(parseCardInput({ ...base, imagenBaseMediaId: null })).toEqual({
      ok: true,
      value: { ...base, imagenBase: null },
    });
    expect(parseCardInput({ ...base, evoluciones: [] })).toEqual({
      ok: true,
      value: { ...base, evoluciones: [] },
    });
  });
  it.each([
    ['no objeto', 'x'],
    ['sin nombre', { descripcion: 'D' }],
    ['sin descripción', { nombre: 'N' }],
    ['campo extra', { ...base, x: 1 }],
    ['nombre no cadena', { ...base, nombre: 1 }],
    ['imagen no uuid', { ...base, imagenBaseMediaId: 'x' }],
    ['imagen numérica', { ...base, imagenBaseMediaId: 1 }],
    ['evoluciones no arreglo', { ...base, evoluciones: 'x' }],
    [
      'más de tres etapas',
      {
        ...base,
        evoluciones: [1, 2, 3, 3].map((etapa) => ({ etapa, imagenMediaId: B })),
      },
    ],
    ['etapa 0', { ...base, evoluciones: [{ etapa: 0, imagenMediaId: B }] }],
    ['etapa 4', { ...base, evoluciones: [{ etapa: 4, imagenMediaId: B }] }],
    [
      'etapa decimal',
      { ...base, evoluciones: [{ etapa: 1.5, imagenMediaId: B }] },
    ],
    [
      'etapa cadena',
      { ...base, evoluciones: [{ etapa: '1', imagenMediaId: B }] },
    ],
    ['etapa sin imagen', { ...base, evoluciones: [{ etapa: 1 }] }],
    [
      'etapa con campo extra',
      { ...base, evoluciones: [{ etapa: 1, imagenMediaId: B, x: 1 }] },
    ],
  ])('forma incorrecta (%s) es 400', (_n, body) => {
    expect(parseCardInput(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it.each([
    ['nombre en blanco', { ...base, nombre: ' ' }],
    ['descripción en blanco', { ...base, descripcion: '' }],
    ['nombre largo', { ...base, nombre: 'a'.repeat(121) }],
    ['descripción larga', { ...base, descripcion: 'a'.repeat(2001) }],
    ['texto con nulo', { ...base, nombre: 'a\0' }],
    [
      'etapa repetida',
      {
        ...base,
        evoluciones: [
          { etapa: 1, imagenMediaId: A },
          { etapa: 1, imagenMediaId: B },
        ],
      },
    ],
  ])('regla incumplida (%s) es 422', (_n, body) => {
    expect(parseCardInput(body)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
});
