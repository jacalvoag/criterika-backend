import { parseAuditInstant, parseAuditQuery } from './audit-query.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';

describe('parseAuditInstant', () => {
  it('conserva los microsegundos y completa con ceros', () => {
    expect(parseAuditInstant('2026-11-28T10:00:00.123456Z')).toBe(
      '2026-11-28T10:00:00.123456Z',
    );
    expect(parseAuditInstant('2026-11-28T10:00:00Z')).toBe(
      '2026-11-28T10:00:00.000000Z',
    );
    expect(parseAuditInstant('2026-11-28T10:00:00.5Z')).toBe(
      '2026-11-28T10:00:00.500000Z',
    );
  });
  it.each([
    '2026-11-28T10:00:00',
    '2026-11-28T10:00:00+00:00',
    '2026-11-28T10:00:00.1234567Z',
    '2026-02-30T10:00:00Z',
    '2026-11-28T25:00:00Z',
    '2026-11-28',
    '',
    7,
    null,
  ])('rechaza %s', (value) => {
    expect(parseAuditInstant(value)).toBeNull();
  });
});

describe('parseAuditQuery', () => {
  it('sin parámetros: límite 20 y sin filtros', () => {
    const r = parseAuditQuery({});
    expect(r).toEqual({
      ok: true,
      value: { filters: {}, limit: 20, cursor: undefined },
    });
  });
  it('normaliza y combina filtros', () => {
    const r = parseAuditQuery({
      limit: '100',
      administradorId: ADMIN.toUpperCase(),
      accion: 'UPDATE',
      recursoTipo: 'cuentas',
      desde: '2026-11-28T10:00:00.000001Z',
      hasta: '2026-11-28T10:00:00.000001Z',
      cursor: 'x',
    });
    expect(r).toEqual({
      ok: true,
      value: {
        limit: 100,
        cursor: 'x',
        filters: {
          administradorId: ADMIN,
          accion: 'UPDATE',
          recursoTipo: 'cuentas',
          desde: '2026-11-28T10:00:00.000001Z',
          hasta: '2026-11-28T10:00:00.000001Z',
        },
      },
    });
  });
  it.each([
    { limit: '0' },
    { limit: '101' },
    { limit: '1.5' },
    { limit: 'abc' },
    { administradorId: 'no-uuid' },
    { accion: '' },
    { accion: 'a'.repeat(81) },
    { accion: 'a\0b' },
    { recursoTipo: '' },
    { recursoTipo: 'a'.repeat(121) },
    { desde: 'ayer' },
    { hasta: '2026-11-28T10:00:00+01:00' },
    { desde: '2026-11-28T11:00:00Z', hasta: '2026-11-28T10:00:00Z' },
    {
      desde: '2026-11-28T10:00:00.000002Z',
      hasta: '2026-11-28T10:00:00.000001Z',
    },
  ])('valor inválido %j: VALIDATION_FAILED', (query) => {
    expect(parseAuditQuery(query)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
  it('acepta accion de 80 y recursoTipo de 120 caracteres', () => {
    expect(
      parseAuditQuery({ accion: 'a'.repeat(80), recursoTipo: 'b'.repeat(120) })
        .ok,
    ).toBe(true);
  });
});
