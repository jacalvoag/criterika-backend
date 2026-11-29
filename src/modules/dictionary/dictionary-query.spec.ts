import { parseDictionaryQuery } from './dictionary-query.js';

describe('parseDictionaryQuery', () => {
  it('sin parámetros: límite 20 y sin filtros', () => {
    expect(parseDictionaryQuery({})).toEqual({
      ok: true,
      value: { filters: {}, limit: 20, cursor: undefined },
    });
  });
  it('conserva q y categoria sin normalizar', () => {
    expect(
      parseDictionaryQuery({
        q: ' Ética_% ',
        categoria: 'Principios',
        limit: '100',
        cursor: 'x',
      }),
    ).toEqual({
      ok: true,
      value: {
        filters: { q: ' Ética_% ', categoria: 'Principios' },
        limit: 100,
        cursor: 'x',
      },
    });
  });
  it('cuenta puntos de código, no unidades UTF-16', () => {
    expect(parseDictionaryQuery({ q: '😀'.repeat(120) }).ok).toBe(true);
    expect(parseDictionaryQuery({ q: '😀'.repeat(121) }).ok).toBe(false);
    expect(parseDictionaryQuery({ categoria: 'a'.repeat(120) }).ok).toBe(true);
  });
  it.each([
    { limit: '0' },
    { limit: '101' },
    { limit: '1.5' },
    { limit: 'abc' },
    { limit: '' },
    { q: '' },
    { q: 'a'.repeat(121) },
    { q: 'a\0b' },
    { categoria: '' },
    { categoria: 'a'.repeat(121) },
    { categoria: 'a\0' },
  ])('valor fuera de regla %j: VALIDATION_FAILED', (query) => {
    expect(parseDictionaryQuery(query)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
});
