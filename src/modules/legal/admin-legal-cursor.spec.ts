import { createHmac } from 'node:crypto';
import { AdminLegalCursorProtection } from './admin-legal-cursor.js';

const SECRET = Buffer.alloc(32, 5);
const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const position = { documentId: '5a3d816f-a27e-4ebf-8183-cf6071829304' };
const binding = { accountId: ACCOUNT };

describe('AdminLegalCursorProtection', () => {
  const cursors = new AdminLegalCursorProtection(SECRET);

  it('ida y vuelta', () => {
    expect(cursors.decode(cursors.encode(position, binding), binding)).toEqual({
      ok: true,
      position,
    });
  });
  it('no transporta la cuenta en claro', () => {
    const payload = Buffer.from(
      cursors.encode(position, binding).split('.')[0],
      'base64url',
    ).toString();
    expect(payload).not.toContain(ACCOUNT);
    expect(JSON.parse(payload)).toEqual({ v: 1, t: position.documentId });
  });
  it('otra cuenta: inválido', () => {
    const cursor = cursors.encode(position, binding);
    expect(cursors.decode(cursor, { accountId: OTHER })).toEqual({ ok: false });
  });
  it('otra clave: inválido', () => {
    const cursor = cursors.encode(position, binding);
    expect(
      new AdminLegalCursorProtection(Buffer.alloc(32, 6)).decode(
        cursor,
        binding,
      ),
    ).toEqual({ ok: false });
  });
  it('un cursor dla colección no sirve aquí (dominio exclusivo)', () => {
    const payload = Buffer.from(
      JSON.stringify({ v: 1, t: position.documentId }),
    ).toString('base64url');
    const mac = createHmac('sha256', SECRET)
      .update('criterika:learning-path-cursor:v1\0')
      .update(payload)
      .update('\0')
      .update(JSON.stringify([ACCOUNT]))
      .digest()
      .toString('base64url');
    expect(cursors.decode(`${payload}.${mac}`, binding)).toEqual({ ok: false });
  });
  it('firma o carga alteradas, estructura rota o demasiado largo', () => {
    const [payload, signature] = cursors.encode(position, binding).split('.');
    const forged = Buffer.from(
      JSON.stringify({ v: 1, t: '5a3d816f-a27e-4ebf-8183-cf6071829305' }),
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
      const mac = createHmac('sha256', SECRET)
        .update('criterika:admin-legal-cursor:v1\0')
        .update(payload)
        .update('\0')
        .update(JSON.stringify([ACCOUNT]))
        .digest()
        .toString('base64url');
      return `${payload}.${mac}`;
    };
    const valid = { v: 1, t: position.documentId };

    it('control positivo: forma válida firmada por el ayudante se decodifica', () => {
      expect(cursors.decode(signed(valid), binding)).toEqual({
        ok: true,
        position,
      });
    });
    it.each([
      ['versión incorrecta', { ...valid, v: 2 }],
      ['versión como texto', { ...valid, v: '1' }],
      ['campo adicional', { ...valid, x: 1 }],
      ['campo faltante', { v: 1 }],
      ['UUID inválido', { ...valid, t: 'no' }],
      [
        'UUID en mayúsculas',
        { ...valid, t: position.documentId.toUpperCase() },
      ],
      ['tipo incorrecto', { v: 1, t: 7 }],
      ['arreglo', [1, valid.t]],
      ['texto', 'texto'],
      ['nulo', null],
    ])('firmada pero con %s: inválido', (_name, value) => {
      expect(cursors.decode(signed(value), binding)).toEqual({ ok: false });
    });
  });
  it('rechaza claves cortas', () => {
    expect(() => new AdminLegalCursorProtection(Buffer.alloc(8))).toThrow();
  });
});
