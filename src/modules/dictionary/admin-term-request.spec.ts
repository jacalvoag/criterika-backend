import {
  parseAdminTermQuery,
  parseReasonBody,
  parseTermBody,
} from './admin-term-request.js';

const full = {
  nombre: 'Privacidad',
  categoria: 'Ética',
  definicion: 'Definición',
  ejemplo: 'Ejemplo',
};

describe('parseTermBody', () => {
  it('acepta el cuerpo completo con y sin fuente', () => {
    expect(parseTermBody(full, true)).toEqual({ ok: true, value: full });
    const withSource = { ...full, fuenteUrl: 'https://example.com/a' };
    expect(parseTermBody(withSource, true)).toEqual({
      ok: true,
      value: withSource,
    });
    expect(parseTermBody({ ...full, fuenteUrl: null }, true).ok).toBe(true);
  });
  it.each([
    ['no es objeto', 'x'],
    ['arreglo', [full]],
    ['nulo', null],
    ['vacío', {}],
    ['campo desconocido', { ...full, extra: 1 }],
    ['falta un campo obligatorio', { nombre: 'a' }],
    ['texto que no es cadena', { ...full, nombre: 3 }],
    ['categoría nula', { ...full, categoria: null }],
    ['fuente que no es cadena', { ...full, fuenteUrl: 4 }],
  ])('creación %s: INVALID_REQUEST', (_n, body) => {
    expect(parseTermBody(body, true)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it.each([
    ['vacío', { ...full, nombre: '' }],
    ['solo espacios', { ...full, nombre: '   ' }],
    ['NUL', { ...full, definicion: 'a\0b' }],
    ['nombre largo', { ...full, nombre: 'a'.repeat(121) }],
    ['definición larga', { ...full, definicion: 'a'.repeat(2001) }],
    ['fuente sin esquema', { ...full, fuenteUrl: 'example.com' }],
    ['fuente javascript', { ...full, fuenteUrl: 'javascript:alert(1)' }],
    [
      'fuente demasiado larga',
      { ...full, fuenteUrl: 'https://a.co/' + 'a'.repeat(2048) },
    ],
  ])('creación %s: VALIDATION_FAILED', (_n, body) => {
    expect(parseTermBody(body, true)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
  it('cuenta puntos de código, no unidades UTF-16', () => {
    expect(parseTermBody({ ...full, nombre: '😀'.repeat(120) }, true).ok).toBe(
      true,
    );
    expect(parseTermBody({ ...full, nombre: '😀'.repeat(121) }, true).ok).toBe(
      false,
    );
  });
  it('la corrección acepta un subconjunto y rechaza el vacío', () => {
    expect(parseTermBody({ ejemplo: 'Nuevo' }, false)).toEqual({
      ok: true,
      value: { ejemplo: 'Nuevo' },
    });
    expect(parseTermBody({ fuenteUrl: null }, false)).toEqual({
      ok: true,
      value: { fuenteUrl: null },
    });
    expect(parseTermBody({}, false)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
    expect(parseTermBody({ nombre: '' }, false)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
  it('un objeto con prototipo propio no es un cuerpo válido', () => {
    class Body {
      nombre = 'a';
    }
    expect(parseTermBody(new Body(), false).ok).toBe(false);
  });
});

describe('parseReasonBody', () => {
  it('recorta y acepta de 10 a 500 caracteres', () => {
    expect(parseReasonBody({ motivo: '  Motivo suficiente  ' })).toEqual({
      ok: true,
      value: 'Motivo suficiente',
    });
    expect(parseReasonBody({ motivo: 'a'.repeat(500) }).ok).toBe(true);
  });
  it.each([
    ['sin cuerpo', undefined],
    ['campo extra', { motivo: 'Motivo suficiente', x: 1 }],
    ['no es cadena', { motivo: 12 }],
  ])('%s: INVALID_REQUEST', (_n, body) => {
    expect(parseReasonBody(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it.each([
    'corto',
    'a'.repeat(501),
    'Motivo\0válido largo',
    '         x        ',
  ])('motivo %j: VALIDATION_FAILED', (motivo) => {
    expect(parseReasonBody({ motivo })).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
});

describe('parseAdminTermQuery', () => {
  it('usa 20 por defecto y acepta q y cursor', () => {
    expect(parseAdminTermQuery({})).toEqual({
      ok: true,
      value: { limit: 20, cursor: undefined, q: undefined },
    });
    expect(
      parseAdminTermQuery({ limit: '100', q: 'priv', cursor: 'c' }),
    ).toEqual({
      ok: true,
      value: { limit: 100, cursor: 'c', q: 'priv' },
    });
  });
  it.each([
    { limit: '0' },
    { limit: '101' },
    { limit: 'x' },
    { q: '' },
    { q: 'a'.repeat(121) },
    { q: 'a\0' },
  ])('%j: VALIDATION_FAILED', (query) => {
    expect(parseAdminTermQuery(query)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
});
