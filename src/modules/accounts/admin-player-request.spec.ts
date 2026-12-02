import {
  MAX_GEM_ADJUSTMENT,
  MAX_LIFE_ADJUSTMENT,
  parseAdjustment,
  parseAdminPlayerPage,
  parseAdminPlayerQuery,
  parseProgressCorrection,
  parseSensitiveAccess,
  parseLegalAcceptanceAccess,
} from './admin-player-request.js';

const UUID = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const MOTIVO = 'Motivo suficiente del caso.';

describe('parseAdminPlayerQuery', () => {
  it('acepta consulta vacía con el límite por omisión', () => {
    expect(parseAdminPlayerQuery({})).toEqual({
      ok: true,
      value: {
        limit: 20,
        cursor: undefined,
        q: undefined,
        estado: undefined,
      },
    });
  });

  it('acepta q, estado, cursor y límite', () => {
    expect(
      parseAdminPlayerQuery({
        q: 'Ana',
        estado: 'SUSPENDIDA',
        cursor: 'c',
        limit: '100',
      }),
    ).toMatchObject({
      ok: true,
      value: { q: 'Ana', estado: 'SUSPENDIDA', cursor: 'c', limit: 100 },
    });
  });

  it.each([
    [{ q: '' }],
    [{ q: 'a\0b' }],
    [{ q: 'x'.repeat(121) }],
    [{ estado: 'OTRA' }],
    [{ limit: '0' }],
    [{ limit: '101' }],
    [{ limit: '1e1' }],
  ])('rechaza %j con 422', (query) => {
    expect(parseAdminPlayerQuery(query)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });

  it('cuenta q en puntos de código y no en unidades UTF-16', () => {
    expect(parseAdminPlayerQuery({ q: '😀'.repeat(120) }).ok).toBe(true);
    expect(parseAdminPlayerQuery({ q: '😀'.repeat(121) }).ok).toBe(false);
  });
});

describe('parseAdminPlayerPage', () => {
  it('valida solo cursor y límite', () => {
    expect(parseAdminPlayerPage({ limit: '5', cursor: 'x' })).toEqual({
      ok: true,
      value: { limit: 5, cursor: 'x' },
    });
    expect(parseAdminPlayerPage({ limit: '500' }).ok).toBe(false);
  });
});

describe('parseSensitiveAccess', () => {
  it('exige motivo y solicitud (puede ser null) y recorta el motivo', () => {
    expect(
      parseSensitiveAccess({
        motivo: `  ${MOTIVO}  `,
        solicitudPrivacidadId: null,
      }),
    ).toEqual({
      ok: true,
      value: { motivo: MOTIVO, solicitudPrivacidadId: null },
    });
    expect(
      parseSensitiveAccess({
        motivo: MOTIVO,
        solicitudPrivacidadId: UUID.toUpperCase(),
      }),
    ).toMatchObject({ ok: true, value: { solicitudPrivacidadId: UUID } });
  });

  it.each([
    [null],
    [[]],
    [{ motivo: MOTIVO }],
    [{ solicitudPrivacidadId: null }],
    [{ motivo: MOTIVO, solicitudPrivacidadId: null, extra: 1 }],
    [{ motivo: 7, solicitudPrivacidadId: null }],
    [{ motivo: MOTIVO, solicitudPrivacidadId: 'no-uuid' }],
    [{ motivo: MOTIVO, solicitudPrivacidadId: 5 }],
  ])('forma inválida %j es 400', (body) => {
    expect(parseSensitiveAccess(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });

  it.each([['corto'], ['x'.repeat(501)], ['con\0nulo en el motivo']])(
    'motivo %j es 422',
    (motivo) => {
      expect(
        parseSensitiveAccess({ motivo, solicitudPrivacidadId: null }),
      ).toEqual({ ok: false, reason: 'VALIDATION_FAILED' });
    },
  );
});

describe('parseAdjustment', () => {
  it('acepta cantidad entera distinta de cero dentro del rango, con caso opcional', () => {
    expect(
      parseAdjustment({ cantidad: -5, motivo: MOTIVO }, MAX_LIFE_ADJUSTMENT),
    ).toEqual({
      ok: true,
      value: { cantidad: -5, motivo: MOTIVO, casoRevisionId: null },
    });
    expect(
      parseAdjustment(
        { cantidad: 100000, motivo: MOTIVO, casoRevisionId: UUID },
        MAX_GEM_ADJUSTMENT,
      ),
    ).toMatchObject({ ok: true, value: { casoRevisionId: UUID } });
  });

  it.each([
    [0, 5],
    [6, 5],
    [-6, 5],
    [100001, 100000],
  ])('cantidad %d con máximo %d es 422', (cantidad, max) => {
    expect(parseAdjustment({ cantidad, motivo: MOTIVO }, max)).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });

  it.each([
    [{ motivo: MOTIVO }],
    [{ cantidad: 1 }],
    [{ cantidad: '1', motivo: MOTIVO }],
    [{ cantidad: 1.5, motivo: MOTIVO }],
    [{ cantidad: Infinity, motivo: MOTIVO }],
    [{ cantidad: 1, motivo: MOTIVO, casoRevisionId: 'x' }],
    [{ cantidad: 1, motivo: MOTIVO, administradorId: UUID }],
    [{ cantidad: 1, motivo: MOTIVO, jugadorId: UUID }],
    [[]],
    [null],
  ])('forma inválida %j es 400 (el autor no viene en el cuerpo)', (body) => {
    expect(parseAdjustment(body, 100000)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });

  it('una forma inválida gana a una regla de negocio incumplida', () => {
    expect(
      parseAdjustment({ cantidad: 0, motivo: MOTIVO, casoRevisionId: 'x' }, 5),
    ).toEqual({ ok: false, reason: 'INVALID_REQUEST' });
  });
});

describe('parseProgressCorrection', () => {
  it('acepta intento y motivo', () => {
    expect(
      parseProgressCorrection({ intentoAprobadoId: UUID, motivo: MOTIVO }),
    ).toEqual({
      ok: true,
      value: { intentoAprobadoId: UUID, motivo: MOTIVO },
    });
  });

  it.each([
    [{ motivo: MOTIVO }],
    [{ intentoAprobadoId: 'x', motivo: MOTIVO }],
    [{ intentoAprobadoId: UUID, motivo: MOTIVO, nivelId: UUID }],
    [null],
  ])('forma inválida %j es 400', (body) => {
    expect(parseProgressCorrection(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });

  it('motivo corto es 422', () => {
    expect(
      parseProgressCorrection({ intentoAprobadoId: UUID, motivo: 'corto' }),
    ).toEqual({ ok: false, reason: 'VALIDATION_FAILED' });
  });
});

describe('parseLegalAcceptanceAccess', () => {
  const valid = { motivo: MOTIVO, solicitudPrivacidadId: null };
  it('normaliza motivo y aplica límite de página', () => {
    expect(
      parseLegalAcceptanceAccess({ ...valid, motivo: `  ${MOTIVO}  ` }),
    ).toEqual({ ok: true, value: { ...valid, limit: 20, cursor: undefined } });
  });
  it.each([0, 101, 1.5, '20', null])('rechaza límite inválido %j', (limit) => {
    expect(parseLegalAcceptanceAccess({ ...valid, limit }).ok).toBe(false);
  });
  it.each([
    { administradorId: UUID },
    { cursor: null },
    { cursor: [] },
    { cursor: '' },
    { cursor: 'x'.repeat(513) },
    { motivo: 'corto' },
    { solicitudPrivacidadId: 'no-uuid' },
  ])('rechaza cuerpo inválido %j', (extra) => {
    expect(parseLegalAcceptanceAccess({ ...valid, ...extra }).ok).toBe(false);
  });
  it('exige el campo de solicitud aunque sea null', () => {
    expect(parseLegalAcceptanceAccess({ motivo: MOTIVO }).ok).toBe(false);
  });
});
