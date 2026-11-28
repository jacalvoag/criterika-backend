import {
  decodeMovementCursor,
  describeGemMovement,
  encodeMovementCursor,
  parsePageLimit,
} from './gem-movements.js';

const MOVEMENT = 'cccccccc-0000-4000-8000-000000000001';
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

describe('cursor de movimientos', () => {
  it('ida y vuelta conserva la posición', () => {
    expect(
      decodeMovementCursor(encodeMovementCursor({ movementId: MOVEMENT })),
    ).toEqual({ ok: true, position: { movementId: MOVEMENT } });
  });

  it('sin cursor empieza desde el más reciente', () => {
    expect(decodeMovementCursor(undefined)).toEqual({
      ok: true,
      position: undefined,
    });
  });

  it.each([
    ['vacío', ''],
    ['caracteres fuera de base64url', 'abc+/='],
    ['más de 512 caracteres', 'a'.repeat(513)],
    ['JSON no válido', Buffer.from('no-json').toString('base64url')],
    ['otra versión', encode({ v: 2, m: MOVEMENT })],
    ['campos extra', encode({ v: 1, m: MOVEMENT, x: 1 })],
    ['posición que no es UUID', encode({ v: 1, m: 'abc' })],
    ['un arreglo', encode([1, MOVEMENT])],
    ['un valor que no es texto', ['a', 'b']],
  ])('rechaza un cursor %s', (_name, cursor) => {
    expect(decodeMovementCursor(cursor)).toEqual({
      ok: false,
      reason: 'INVALID_CURSOR',
    });
  });
});

describe('parsePageLimit', () => {
  it('usa 20 por defecto y acepta los límites 1 y 100', () => {
    expect(parsePageLimit(undefined)).toEqual({ ok: true, limit: 20 });
    expect(parsePageLimit('1')).toEqual({ ok: true, limit: 1 });
    expect(parsePageLimit('100')).toEqual({ ok: true, limit: 100 });
  });

  it.each(['0', '101', '-1', '1.5', '01', 'abc', '', ' 5', '1e2'])(
    'rechaza %j',
    (value) => {
      expect(parsePageLimit(value)).toEqual({
        ok: false,
        reason: 'INVALID_LIMIT',
      });
    },
  );

  it('rechaza un límite repetido', () => {
    expect(parsePageLimit(['5', '6'])).toEqual({
      ok: false,
      reason: 'INVALID_LIMIT',
    });
  });
});

describe('describeGemMovement', () => {
  const row = {
    id: MOVEMENT,
    tipo: 'AJUSTE_ADMIN',
    cantidad: -50,
    saldoPosterior: 100,
    creadoEn: new Date('2026-11-15T20:00:00Z'),
    referenciaId: 'dddddddd-0000-4000-8000-000000000001',
  };

  it('describe con texto público fijo por tipo y conserva la referencia', () => {
    expect(describeGemMovement(row)).toEqual({
      ok: true,
      movement: {
        ...row,
        creadoEn: '2026-11-15T20:00:00.000Z',
        descripcion: 'Ajuste administrativo',
      },
    });
  });

  it('cada tipo del contrato tiene descripción de hasta 200 caracteres', () => {
    for (const tipo of [
      'RECOMPENSA_NIVEL',
      'COMPRA_VIDAS',
      'EVOLUCION',
      'AJUSTE_ADMIN',
    ]) {
      const result = describeGemMovement({ ...row, tipo });
      expect(
        result.ok && result.movement.descripcion.length,
      ).toBeLessThanOrEqual(200);
    }
  });

  it('rechaza un tipo fuera del contrato', () => {
    expect(describeGemMovement({ ...row, tipo: 'toString' })).toEqual({
      ok: false,
      reason: 'UNKNOWN_TYPE',
    });
  });
});
