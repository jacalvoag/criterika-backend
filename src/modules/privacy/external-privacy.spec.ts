import { parseExternalPrivacyRequestInput } from './external-privacy.js';

const body = {
  nombreSolicitante: '  Persona Solicitante ',
  tipo: 'RECTIFICACION',
  alcance: 'DATOS_ESPECIFICOS',
  descripcion: 'Solicito corregir el correo de mi cuenta.',
  rectificaciones: [{ campo: 'CORREO', valor: 'nuevo@example.invalid' }],
};

describe('parseExternalPrivacyRequestInput', () => {
  it('reutiliza las reglas de la solicitud propia y añade el nombre declarado', () => {
    expect(parseExternalPrivacyRequestInput(body)).toEqual({
      ok: true,
      value: {
        name: 'Persona Solicitante',
        request: {
          type: 'RECTIFICACION',
          scope: 'DATOS_ESPECIFICOS',
          description: 'Solicito corregir el correo de mi cuenta.',
          rectifications: [{ field: 'CORREO', value: 'nuevo@example.invalid' }],
          purposes: [],
        },
      },
    });
  });

  it('nombre ausente o fuera de rango y campos ajenos se informan juntos', () => {
    const result = parseExternalPrivacyRequestInput({
      ...body,
      nombreSolicitante: 'x'.repeat(121),
      correo: 'otra@example.invalid',
      rectificaciones: [],
    });
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
    if (result.ok || result.code !== 'VALIDATION_FAILED') return;
    expect(result.errors.map((e) => `${e.path}:${e.code}`).sort()).toEqual([
      'correo:UNKNOWN_FIELD',
      'nombreSolicitante:LENGTH',
      'rectificaciones:REQUIRED',
    ]);
    const { nombreSolicitante: _omit, ...withoutName } = body;
    expect(parseExternalPrivacyRequestInput(withoutName)).toMatchObject({
      ok: false,
      errors: [{ path: 'nombreSolicitante', code: 'REQUIRED' }],
    });
  });

  it('lo que no es objeto es 400', () => {
    for (const value of [null, [], 'texto', 3])
      expect(parseExternalPrivacyRequestInput(value)).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
  });
});
