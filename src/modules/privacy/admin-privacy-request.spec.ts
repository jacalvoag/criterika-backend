import {
  isCivilDate,
  parseExtension,
  parseIdentityCheck,
  parseMessage,
  parsePrivacyQuery,
  parseResolution,
} from './admin-privacy-request.js';

const resolution = (extra: Record<string, unknown> = {}) => ({
  resultado: 'PROCEDENTE',
  motivo: 'Motivo.',
  fundamento: 'Fundamento.',
  bloqueoHasta: null,
  datosConservados: [],
  ...extra,
});
const reasonOf = (value: { ok: boolean; reason?: string }) =>
  value.ok ? 'ok' : value.reason;

describe('parámetros de la bandeja de privacidad', () => {
  it('acepta estado y tipo del contrato y rechaza otros valores con 422', () => {
    expect(
      parsePrivacyQuery({ estado: 'EN_REVISION', tipo: 'ACCESO' }).ok,
    ).toBe(true);
    expect(reasonOf(parsePrivacyQuery({ estado: 'X' }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(reasonOf(parsePrivacyQuery({ tipo: 'X' }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(reasonOf(parsePrivacyQuery({ limit: '101' }))).toBe(
      'VALIDATION_FAILED',
    );
  });
});

describe('verificación de identidad', () => {
  const ok = {
    resultado: 'VERIFICADA',
    motivo: 'Documento cotejado.',
    evidenciasMediaIds: [],
  };
  const A = '00000000-0000-4000-8000-000000000001';
  it('exige los tres campos y ningún otro', () => {
    expect(parseIdentityCheck(ok).ok).toBe(true);
    expect(reasonOf(parseIdentityCheck({ ...ok, otro: 1 }))).toBe(
      'INVALID_REQUEST',
    );
    expect(reasonOf(parseIdentityCheck({ resultado: 'VERIFICADA' }))).toBe(
      'INVALID_REQUEST',
    );
    expect(reasonOf(parseIdentityCheck({ ...ok, resultado: 'X' }))).toBe(
      'INVALID_REQUEST',
    );
    expect(reasonOf(parseIdentityCheck([]))).toBe('INVALID_REQUEST');
  });
  it('limita la evidencia a cinco UUID únicos y normaliza a minúsculas', () => {
    expect(
      reasonOf(parseIdentityCheck({ ...ok, evidenciasMediaIds: [A, A] })),
    ).toBe('VALIDATION_FAILED');
    expect(
      reasonOf(
        parseIdentityCheck({ ...ok, evidenciasMediaIds: Array(6).fill(A) }),
      ),
    ).toBe('INVALID_REQUEST');
    expect(
      reasonOf(parseIdentityCheck({ ...ok, evidenciasMediaIds: ['x'] })),
    ).toBe('INVALID_REQUEST');
    const upper = parseIdentityCheck({
      ...ok,
      evidenciasMediaIds: [A.toUpperCase()],
    });
    expect(upper.ok && upper.value.evidenciasMediaIds).toEqual([A]);
  });
  it('el motivo mide entre 10 y 500 caracteres', () => {
    expect(reasonOf(parseIdentityCheck({ ...ok, motivo: 'corto' }))).toBe(
      'VALIDATION_FAILED',
    );
  });
});

describe('mensaje y ampliación', () => {
  it('el mensaje tiene de 1 a 2000 caracteres, sin NUL ni solo espacios', () => {
    expect(parseMessage({ mensaje: 'Hola' }).ok).toBe(true);
    expect(reasonOf(parseMessage({ mensaje: '   ' }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(reasonOf(parseMessage({ mensaje: 'a\0b' }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(reasonOf(parseMessage({ mensaje: 'x'.repeat(2001) }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(reasonOf(parseMessage({ mensaje: 1 }))).toBe('INVALID_REQUEST');
    expect(reasonOf(parseMessage({ mensaje: 'a', otro: 1 }))).toBe(
      'INVALID_REQUEST',
    );
  });
  it('la fase es RESPUESTA o EJECUCION', () => {
    expect(
      parseExtension({ fase: 'EJECUCION', motivo: 'Motivo suficiente.' }).ok,
    ).toBe(true);
    expect(
      reasonOf(parseExtension({ fase: 'OTRA', motivo: 'Motivo suficiente.' })),
    ).toBe('INVALID_REQUEST');
    expect(reasonOf(parseExtension({ fase: 'RESPUESTA', motivo: 'x' }))).toBe(
      'VALIDATION_FAILED',
    );
  });
});

describe('resolución', () => {
  it('acepta la forma mínima del contrato', () => {
    expect(parseResolution(resolution()).ok).toBe(true);
  });
  it('exige bloqueoHasta y datosConservados y rechaza campos desconocidos', () => {
    const { bloqueoHasta: _a, ...noHold } = resolution();
    const { datosConservados: _b, ...noKept } = resolution();
    expect(reasonOf(parseResolution(noHold))).toBe('INVALID_REQUEST');
    expect(reasonOf(parseResolution(noKept))).toBe('INVALID_REQUEST');
    expect(reasonOf(parseResolution(resolution({ otro: 1 })))).toBe(
      'INVALID_REQUEST',
    );
    expect(reasonOf(parseResolution(resolution({ resultado: 'X' })))).toBe(
      'INVALID_REQUEST',
    );
  });
  it('un bloqueo necesita fecha y datos mínimos, o ninguno de los dos', () => {
    const date = '2030-01-01T00:00:00.000Z';
    expect(reasonOf(parseResolution(resolution({ bloqueoHasta: date })))).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      reasonOf(parseResolution(resolution({ datosConservados: ['dato'] }))),
    ).toBe('VALIDATION_FAILED');
    const both = parseResolution(
      resolution({ bloqueoHasta: date, datosConservados: ['dato'] }),
    );
    expect(both.ok && both.value.bloqueoHasta?.toISOString()).toBe(date);
    expect(
      reasonOf(
        parseResolution(
          resolution({ bloqueoHasta: '2030-01-01', datosConservados: ['d'] }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
  });
  it('las correcciones son del contrato, únicas, con valor válido; el correo se normaliza y solo es una autorización', () => {
    const one = parseResolution(
      resolution({
        rectificacionesAprobadas: [
          { campo: 'FECHA_NACIMIENTO', valor: '1999-12-31' },
        ],
      }),
    );
    expect(one.ok).toBe(true);
    const mail = parseResolution(
      resolution({
        rectificacionesAprobadas: [
          { campo: 'CORREO', valor: '  Nuevo.Correo@Example.INVALID ' },
        ],
      }),
    );
    expect(mail.ok && mail.value.rectificacionesAprobadas).toEqual([
      { campo: 'CORREO', valor: 'nuevo.correo@example.invalid' },
    ]);
    for (const bad of [
      [{ campo: 'CORREO', valor: 'sin-arroba' }],
      [{ campo: 'CORREO', valor: 'a@b@example.invalid' }],
      [{ campo: 'ROL', valor: 'ADMIN' }],
      [{ campo: 'FECHA_NACIMIENTO', valor: '2000-02-31' }],
      [
        { campo: 'NOMBRE', valor: 'A' },
        { campo: 'NOMBRE', valor: 'B' },
      ],
      [{ campo: 'NOMBRE', valor: '' }],
      [{ campo: 'NOMBRE', valor: 'x'.repeat(121) }],
    ])
      expect(
        reasonOf(
          parseResolution(resolution({ rectificacionesAprobadas: bad })),
        ),
      ).toBe('VALIDATION_FAILED');
    expect(
      reasonOf(
        parseResolution(
          resolution({ rectificacionesAprobadas: [{ campo: 'NOMBRE' }] }),
        ),
      ),
    ).toBe('INVALID_REQUEST');
  });
  it('una improcedente no aprueba correcciones ni finalidades; las finalidades son únicas', () => {
    expect(
      reasonOf(
        parseResolution(
          resolution({
            resultado: 'IMPROCEDENTE',
            finalidadesAfectadasIds: ['ANALITICA'],
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      reasonOf(
        parseResolution(
          resolution({ finalidadesAfectadasIds: ['ANALITICA', 'ANALITICA'] }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      reasonOf(
        parseResolution(resolution({ finalidadesAfectadasIds: ['ab'] })),
      ),
    ).toBe('VALIDATION_FAILED');
  });
});

describe('fecha civil', () => {
  it('solo acepta fechas que existen', () => {
    expect(isCivilDate('2024-02-29')).toBe(true);
    expect(isCivilDate('2023-02-29')).toBe(false);
    expect(isCivilDate('2023-1-1')).toBe(false);
  });
});
