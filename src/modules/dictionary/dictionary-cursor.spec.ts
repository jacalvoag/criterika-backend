import { createHmac } from 'node:crypto';
import { DictionaryCursorProtection } from './dictionary-cursor.js';

const SECRET = Buffer.alloc(32, 5);
const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const position = { termId: '5a3d816f-a27e-4ebf-8183-cf6071829304' };
const binding = { accountId: ACCOUNT, filters: { q: 'ética' } };

describe('DictionaryCursorProtection', () => {
  const cursors = new DictionaryCursorProtection(SECRET);

  it('ida y vuelta', () => {
    expect(cursors.decode(cursors.encode(position, binding), binding)).toEqual({
      ok: true,
      position,
    });
  });
  it('no transporta cuenta, búsqueda ni categoría en claro', () => {
    const cursor = cursors.encode(position, {
      accountId: ACCOUNT,
      filters: { q: 'ética', categoria: 'Principios' },
    });
    const payload = Buffer.from(cursor.split('.')[0], 'base64url').toString();
    expect(payload).not.toMatch(/c1|ética|Principios/);
    expect(JSON.parse(payload)).toEqual({ v: 1, t: position.termId });
  });
  it('otra cuenta u otros filtros: inválido', () => {
    const cursor = cursors.encode(position, binding);
    for (const other of [
      { ...binding, accountId: OTHER },
      { ...binding, filters: {} },
      { ...binding, filters: { q: 'ETICA' } },
      { ...binding, filters: { q: 'ética', categoria: 'x' } },
    ])
      expect(cursors.decode(cursor, other)).toEqual({ ok: false });
  });
  it('otra clave: inválido', () => {
    const cursor = cursors.encode(position, binding);
    expect(
      new DictionaryCursorProtection(Buffer.alloc(32, 6)).decode(
        cursor,
        binding,
      ),
    ).toEqual({ ok: false });
  });
  it('el tamaño de página no forma parte de la firma', () => {
    // El vínculo solo usa cuenta, q y categoria: cambiar limit no existe en él.
    const cursor = cursors.encode(position, binding);
    expect(cursors.decode(cursor, { ...binding }).ok).toBe(true);
  });
  it('firma o carga alteradas, estructura rota o demasiado largo', () => {
    const [payload, signature] = cursors.encode(position, binding).split('.');
    const forged = Buffer.from(
      JSON.stringify({ v: 1, t: OTHER.replace('c2', 'c3') }),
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
        .update('criterika:dictionary-cursor:v1\0')
        .update(payload)
        .update('\0')
        .update(JSON.stringify([ACCOUNT, 'ética', null]))
        .digest()
        .toString('base64url');
      return `${payload}.${mac}`;
    };
    const valid = { v: 1, t: position.termId };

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
      ['UUID en mayúsculas', { ...valid, t: position.termId.toUpperCase() }],
      ['tipo incorrecto', { v: 1, t: 7 }],
      ['arreglo', [1, valid.t]],
      ['texto', 'texto'],
      ['nulo', null],
    ])('firmada pero con %s: inválido', (_name, value) => {
      expect(cursors.decode(signed(value), binding)).toEqual({ ok: false });
    });
  });
  it('rechaza claves cortas', () => {
    expect(() => new DictionaryCursorProtection(Buffer.alloc(8))).toThrow();
  });
});
