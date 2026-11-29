import { createHmac } from 'node:crypto';
import { AuditCursorProtection } from './audit-cursor.js';

const SECRET = Buffer.alloc(32, 7);
const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const position = {
  ocurridoEn: '2026-11-28T10:00:00.123456Z',
  id: '5a3d816f-a27e-4ebf-8183-cf6071829304',
};
const binding = { accountId: ACCOUNT, filters: { accion: 'UPDATE' } };

describe('AuditCursorProtection', () => {
  const cursors = new AuditCursorProtection(SECRET);

  it('ida y vuelta conservando los microsegundos', () => {
    const cursor = cursors.encode(position, binding);
    expect(cursors.decode(cursor, binding)).toEqual({ ok: true, position });
  });
  it('no contiene cuenta, filtros ni datos personales en claro', () => {
    const cursor = cursors.encode(position, binding);
    const payload = Buffer.from(cursor.split('.')[0], 'base64url').toString();
    expect(payload).not.toContain(ACCOUNT);
    expect(payload).not.toContain('UPDATE');
    expect(JSON.parse(payload)).toEqual({
      v: 1,
      t: position.ocurridoEn,
      i: position.id,
    });
  });
  it('otra cuenta: inválido', () => {
    const cursor = cursors.encode(position, binding);
    expect(cursors.decode(cursor, { ...binding, accountId: OTHER })).toEqual({
      ok: false,
    });
  });
  it('otros filtros (también con otra precisión): inválido', () => {
    const cursor = cursors.encode(position, binding);
    for (const filters of [
      {},
      { accion: 'DELETE' },
      { accion: 'UPDATE', recursoTipo: 'x' },
      { accion: 'UPDATE', desde: '2026-11-28T10:00:00.000000Z' },
    ])
      expect(cursors.decode(cursor, { ...binding, filters })).toEqual({
        ok: false,
      });
  });
  it('otra clave: inválido', () => {
    const cursor = cursors.encode(position, binding);
    expect(
      new AuditCursorProtection(Buffer.alloc(32, 8)).decode(cursor, binding),
    ).toEqual({ ok: false });
  });
  it('firma o carga alteradas, estructura rota o demasiado largo', () => {
    const cursor = cursors.encode(position, binding);
    const [payload, signature] = cursor.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        v: 1,
        t: '2030-01-01T00:00:00.000000Z',
        i: position.id,
      }),
    ).toString('base64url');
    for (const bad of [
      '',
      'abc',
      `${payload}.`,
      `.${signature}`,
      `${payload}x.${signature}`,
      `${payload}.${signature}x`,
      `${forged}.${signature}`,
      `${payload}.${signature}.extra`,
      'a'.repeat(600),
      '%%%.%%%',
    ])
      expect(cursors.decode(bad, binding)).toEqual({ ok: false });
  });
  describe('cargas con firma válida', () => {
    // Firma independiente de la implementación: misma construcción del HMAC.
    const signed = (value: unknown) => {
      const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
      const bound = JSON.stringify([ACCOUNT, null, 'UPDATE', null, null, null]);
      const mac = createHmac('sha256', SECRET)
        .update('criterika:audit-cursor:v1\0')
        .update(payload)
        .update('\0')
        .update(bound)
        .digest()
        .toString('base64url');
      return `${payload}.${mac}`;
    };
    const valid = { v: 1, t: position.ocurridoEn, i: position.id };

    it('control positivo: forma válida firmada por el ayudante se decodifica', () => {
      expect(cursors.decode(signed(valid), binding)).toEqual({
        ok: true,
        position,
      });
    });
    it.each([
      ['versión incorrecta', { ...valid, v: 2 }],
      ['campo adicional', { ...valid, x: 1 }],
      ['campo faltante', { v: 1, t: valid.t }],
      ['fecha de formato inválido', { ...valid, t: 'hoy' }],
      ['fecha sin microsegundos', { ...valid, t: '2026-11-28T10:00:00Z' }],
      ['UUID inválido', { ...valid, i: 'no' }],
      ['tipos incorrectos', { v: '1', t: 5, i: 7 }],
      ['estructura de arreglo', [1, valid.t, valid.i]],
      ['valor no objeto', 'texto'],
      ['nulo', null],
    ])('firmada pero con %s: inválido', (_name, value) => {
      expect(cursors.decode(signed(value), binding)).toEqual({ ok: false });
    });
  });
  it('rechaza claves cortas', () => {
    expect(() => new AuditCursorProtection(Buffer.alloc(8))).toThrow();
  });
});
