import {
  parseProfileChanges,
  parseProfileIfMatch,
} from './player-profile-request.js';

describe('parseProfileIfMatch', () => {
  it('acepta una única versión fuerte', () => {
    expect(parseProfileIfMatch('"v1"')).toEqual({ ok: true, value: 1n });
    expect(parseProfileIfMatch('"v9007199254740991"')).toEqual({
      ok: true,
      value: 9007199254740991n,
    });
  });
  it('conserva versiones grandes como bigint, sin redondear', () => {
    expect(parseProfileIfMatch('"v9007199254740993"')).toEqual({
      ok: true,
      value: 9007199254740993n,
    });
    expect(parseProfileIfMatch('"v' + '9'.repeat(25) + '"')).toEqual({
      ok: true,
      value: BigInt('9'.repeat(25)),
    });
  });
  it('ausencia es 428', () => {
    expect(parseProfileIfMatch(undefined)).toEqual({
      ok: false,
      reason: 'IF_MATCH_REQUIRED',
    });
  });
  it.each([
    '',
    '*',
    'W/"v1"',
    'v1',
    '"v0"',
    '"v01"',
    '"v-1"',
    '"v1.5"',
    '"v1e2"',
    ' "v1"',
    '"v1" ',
    '"v1", "v2"',
    '"v1","v1"',
    '"V1"',
    '"v1"x',
    ['"v1"'],
    1,
    null,
  ])('%j es 400', (value) => {
    expect(parseProfileIfMatch(value)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
});

describe('parseProfileChanges', () => {
  it('nombre, apellidos o ambos, con recorte', () => {
    expect(parseProfileChanges({ nombre: ' Ana ' })).toEqual({
      ok: true,
      value: { nombre: 'Ana' },
    });
    expect(parseProfileChanges({ apellidos: 'Pérez' })).toEqual({
      ok: true,
      value: { apellidos: 'Pérez' },
    });
    expect(parseProfileChanges({ nombre: 'Ana', apellidos: 'Pérez' })).toEqual({
      ok: true,
      value: { nombre: 'Ana', apellidos: 'Pérez' },
    });
  });
  it('admite acentos, apóstrofos, guiones y Unicode fuera del plano básico', () => {
    for (const name of [
      "D'Angelo",
      'Jean-Luc',
      'Ñandú Çelik',
      '李小龍',
      'Zoë 𝒜𝒷',
    ]) {
      expect(parseProfileChanges({ nombre: name })).toEqual({
        ok: true,
        value: { nombre: name },
      });
    }
  });
  it('límites: 120 puntos de código sí, 121 no (los pares sustitutos cuentan una vez)', () => {
    expect(parseProfileChanges({ nombre: 'a'.repeat(120) }).ok).toBe(true);
    expect(parseProfileChanges({ nombre: '𝒜'.repeat(120) }).ok).toBe(true);
    expect(parseProfileChanges({ nombre: 'a'.repeat(121) })).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
    expect(parseProfileChanges({ nombre: '𝒜'.repeat(121) })).toEqual({
      ok: false,
      reason: 'VALIDATION_FAILED',
    });
  });
  it.each(['', '   ', 'a\0b'])(
    'texto %j incumple la regla de nombre (422)',
    (value) => {
      expect(parseProfileChanges({ apellidos: value })).toEqual({
        ok: false,
        reason: 'VALIDATION_FAILED',
      });
    },
  );
  it.each([
    undefined,
    null,
    [],
    [{ nombre: 'Ana' }],
    'Ana',
    7,
    {},
    { nombre: null },
    { nombre: 5 },
    { nombre: ['Ana'] },
    { nombre: { x: 1 } },
    { nombre: 'Ana', correo: 'a@b.c' },
    { nombre: 'Ana', fechaNacimiento: '2000-01-01' },
    { nombre: 'Ana', rol: 'ADMIN' },
    { nombre: 'Ana', version: 3 },
    { id: 'x' },
    Object.create({ nombre: 'Ana' }),
  ])('%j es 400', (body) => {
    expect(parseProfileChanges(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
  it('un __proto__ propio no cuela campos', () => {
    expect(
      parseProfileChanges(
        JSON.parse('{"nombre":"Ana","__proto__":{"rol":"X"}}'),
      ),
    ).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });
});
