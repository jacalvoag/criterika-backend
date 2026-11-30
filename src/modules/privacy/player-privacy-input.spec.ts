import {
  parsePrivacyMessageInput,
  parsePrivacyRequestInput,
} from './player-privacy-input.js';

const base = {
  tipo: 'ACCESO',
  alcance: 'TODOS_MIS_DATOS',
  descripcion: 'Solicito una copia de mis datos.',
};
const codes = (result: ReturnType<typeof parsePrivacyRequestInput>) =>
  result.ok || result.code !== 'VALIDATION_FAILED'
    ? []
    : result.errors.map((e) => `${e.path}:${e.code}`);

describe('parsePrivacyRequestInput', () => {
  it('acepta el mínimo del contrato y normaliza la descripción', () => {
    expect(
      parsePrivacyRequestInput({
        ...base,
        descripcion: '  ' + base.descripcion,
      }),
    ).toEqual({
      ok: true,
      value: {
        type: 'ACCESO',
        scope: 'TODOS_MIS_DATOS',
        description: base.descripcion,
        rectifications: [],
        purposes: [],
      },
    });
  });

  it('un cuerpo que no es objeto es 400', () => {
    for (const body of [null, 'x', [], 3])
      expect(parsePrivacyRequestInput(body)).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
  });

  it('propiedades desconocidas, enums y longitudes son 422 con ruta', () => {
    const r = parsePrivacyRequestInput({
      tipo: 'BORRAR',
      alcance: 'TODO',
      descripcion: 'corta',
      correo: 'x@example.invalid',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('VALIDATION_FAILED');
    expect(codes(r).sort()).toEqual([
      'alcance:INVALID_VALUE',
      'correo:UNKNOWN_FIELD',
      'descripcion:LENGTH',
      'tipo:INVALID_VALUE',
    ]);
    expect(
      codes(
        parsePrivacyRequestInput({ ...base, descripcion: 'x'.repeat(2001) }),
      ),
    ).toEqual(['descripcion:LENGTH']);
  });

  it('RECTIFICACION exige cambios válidos sin campos repetidos', () => {
    const rect = {
      ...base,
      tipo: 'RECTIFICACION',
      alcance: 'DATOS_ESPECIFICOS',
    };
    expect(codes(parsePrivacyRequestInput(rect))).toEqual([
      'rectificaciones:REQUIRED',
    ]);
    expect(
      codes(
        parsePrivacyRequestInput({
          ...rect,
          rectificaciones: [
            { campo: 'NOMBRE', valor: 'Ana' },
            { campo: 'NOMBRE', valor: 'Eva' },
          ],
        }),
      ),
    ).toEqual(['rectificaciones[1].campo:DUPLICATE']);
    expect(
      codes(
        parsePrivacyRequestInput({
          ...rect,
          rectificaciones: [
            { campo: 'FECHA_NACIMIENTO', valor: '2001-02-30' },
            { campo: 'CORREO', valor: 'sin-arroba' },
            { campo: 'ROL', valor: 'ADMIN' },
            { campo: 'APELLIDOS', valor: '   ' },
          ],
        }),
      ).sort(),
    ).toEqual([
      'rectificaciones[0].valor:INVALID_VALUE',
      'rectificaciones[1].valor:INVALID_VALUE',
      'rectificaciones[2].campo:INVALID_VALUE',
      'rectificaciones[3].valor:LENGTH',
    ]);
    const ok = parsePrivacyRequestInput({
      ...rect,
      rectificaciones: [
        { campo: 'NOMBRE', valor: ' Ana ' },
        { campo: 'FECHA_NACIMIENTO', valor: '2000-02-29' },
        { campo: 'CORREO', valor: 'Nuevo@Example.invalid' },
      ],
    });
    expect(ok).toMatchObject({
      ok: true,
      value: {
        rectifications: [
          { field: 'NOMBRE', value: 'Ana' },
          { field: 'FECHA_NACIMIENTO', value: '2000-02-29' },
          { field: 'CORREO', value: 'Nuevo@Example.invalid' },
        ],
      },
    });
  });

  it('rectificaciones y finalidades solo en los tipos que las usan', () => {
    expect(
      codes(
        parsePrivacyRequestInput({
          ...base,
          rectificaciones: [{ campo: 'NOMBRE', valor: 'Ana' }],
          finalidadesIds: ['cuenta'],
        }),
      ).sort(),
    ).toEqual(['finalidadesIds:NOT_ALLOWED', 'rectificaciones:NOT_ALLOWED']);
    expect(
      parsePrivacyRequestInput({
        ...base,
        tipo: 'OPOSICION',
        finalidadesIds: ['cuenta', 'analitica'],
      }),
    ).toMatchObject({ ok: true, value: { purposes: ['analitica', 'cuenta'] } });
    expect(
      codes(
        parsePrivacyRequestInput({
          ...base,
          tipo: 'REVOCACION',
          finalidadesIds: ['cuenta', 'cuenta', 'x'],
        }),
      ).sort(),
    ).toEqual(['finalidadesIds:DUPLICATE', 'finalidadesIds[2]:LENGTH']);
  });
});

describe('parsePrivacyMessageInput', () => {
  it('solo mensaje, 1 a 2000 caracteres útiles', () => {
    expect(parsePrivacyMessageInput({ mensaje: ' Hola ' })).toEqual({
      ok: true,
      value: 'Hola',
    });
    expect(parsePrivacyMessageInput([])).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    for (const body of [
      { mensaje: '   ' },
      { mensaje: 'x'.repeat(2001) },
      { mensaje: 'a', extra: 1 },
      {},
    ])
      expect(parsePrivacyMessageInput(body)).toMatchObject({
        ok: false,
        code: 'VALIDATION_FAILED',
      });
  });
});
