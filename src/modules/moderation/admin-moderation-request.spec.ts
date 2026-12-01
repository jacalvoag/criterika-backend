import {
  parseCaseQuery,
  parseCaseResolution,
  parseModerationPage,
  parseReasonInput,
  parseSanctionInput,
} from './admin-moderation-request.js';

const MOTIVO = 'Motivo suficiente del caso.';
const UUID = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const INVALID = { ok: false, reason: 'INVALID_REQUEST' };
const FAILED = { ok: false, reason: 'VALIDATION_FAILED' };

describe('parseSanctionInput', () => {
  it.each([1, 3, 7])('acepta temporal de %i día(s)', (duracionDias) => {
    expect(
      parseSanctionInput({ tipo: 'TEMPORAL', duracionDias, motivo: MOTIVO }),
    ).toEqual({
      ok: true,
      value: { tipo: 'TEMPORAL', duracionDias, motivo: MOTIVO },
    });
  });

  it('acepta bloqueo sin duración', () => {
    expect(parseSanctionInput({ tipo: 'BLOQUEO', motivo: MOTIVO })).toEqual({
      ok: true,
      value: { tipo: 'BLOQUEO', motivo: MOTIVO },
    });
  });

  it.each([
    [null],
    [[]],
    [{ motivo: MOTIVO }],
    [{ tipo: 'OTRO', motivo: MOTIVO }],
    [{ tipo: 'TEMPORAL', motivo: MOTIVO }],
    [{ tipo: 'TEMPORAL', duracionDias: '3', motivo: MOTIVO }],
    [{ tipo: 'TEMPORAL', duracionDias: 1.5, motivo: MOTIVO }],
    [{ tipo: 'BLOQUEO', duracionDias: 3, motivo: MOTIVO }],
    [{ tipo: 'BLOQUEO', motivo: MOTIVO, administradorId: UUID }],
    [{ tipo: 'BLOQUEO' }],
  ])('rechaza la forma %j', (body) => {
    expect(parseSanctionInput(body)).toEqual(INVALID);
  });

  it.each([
    [{ tipo: 'TEMPORAL', duracionDias: 2, motivo: MOTIVO }],
    [{ tipo: 'TEMPORAL', duracionDias: 0, motivo: MOTIVO }],
    [{ tipo: 'BLOQUEO', motivo: 'corto' }],
    [{ tipo: 'BLOQUEO', motivo: 'x'.repeat(501) }],
  ])('rechaza la regla %j con 422', (body) => {
    expect(parseSanctionInput(body)).toEqual(FAILED);
  });
});

describe('parseReasonInput', () => {
  it('acepta solo el motivo', () => {
    expect(parseReasonInput({ motivo: MOTIVO })).toEqual({
      ok: true,
      value: { motivo: MOTIVO },
    });
  });

  it('rechaza campos ajenos, ausencia y motivo corto', () => {
    expect(parseReasonInput({ motivo: MOTIVO, otro: 1 })).toEqual(INVALID);
    expect(parseReasonInput({})).toEqual(INVALID);
    expect(parseReasonInput({ motivo: 'corto' })).toEqual(FAILED);
  });
});

describe('parseCaseResolution', () => {
  it('descartar no admite referencias', () => {
    expect(
      parseCaseResolution({
        resultado: 'DESCARTADO',
        motivo: MOTIVO,
        correccionesIds: [],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseCaseResolution({
        resultado: 'DESCARTADO',
        motivo: MOTIVO,
        correccionesIds: [UUID],
      }),
    ).toEqual(FAILED);
  });

  it('corregir exige referencias únicas y las normaliza a minúsculas', () => {
    expect(
      parseCaseResolution({
        resultado: 'CORREGIDO',
        motivo: MOTIVO,
        correccionesIds: [UUID.toUpperCase()],
      }),
    ).toEqual({
      ok: true,
      value: {
        resultado: 'CORREGIDO',
        motivo: MOTIVO,
        correccionesIds: [UUID],
      },
    });
    for (const correccionesIds of [[], [UUID, UUID]])
      expect(
        parseCaseResolution({
          resultado: 'CORREGIDO',
          motivo: MOTIVO,
          correccionesIds,
        }),
      ).toEqual(FAILED);
  });

  it('rechaza forma inválida, más de 20 referencias y ids no UUID', () => {
    const base = { resultado: 'CORREGIDO', motivo: MOTIVO };
    expect(parseCaseResolution({ ...base })).toEqual(INVALID);
    expect(parseCaseResolution({ ...base, correccionesIds: ['x'] })).toEqual(
      INVALID,
    );
    expect(
      parseCaseResolution({
        ...base,
        correccionesIds: Array.from({ length: 21 }, () => UUID),
      }),
    ).toEqual(INVALID);
    expect(
      parseCaseResolution({
        ...base,
        resultado: 'OTRO',
        correccionesIds: [UUID],
      }),
    ).toEqual(INVALID);
  });
});

describe('consultas', () => {
  it('paginación: límite validado', () => {
    expect(parseModerationPage({}).ok).toBe(true);
    expect(parseModerationPage({ limit: '0' })).toEqual(FAILED);
  });

  it('casos: filtra por estado conocido', () => {
    expect(parseCaseQuery({ estado: 'PENDIENTE' }).ok).toBe(true);
    expect(parseCaseQuery({ estado: 'otro' })).toEqual(FAILED);
  });
});
