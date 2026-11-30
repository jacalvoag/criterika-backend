import { AdminPageCursor } from './admin-page-cursor.js';

const secret = Buffer.alloc(32, 7);
const ANCHOR = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const binding = ['admin-1', 'filtro'];

describe('AdminPageCursor', () => {
  const cursor = new AdminPageCursor(secret, 'terms');
  it('ida y vuelta con la misma cuenta y los mismos filtros', () => {
    expect(cursor.decode(cursor.encode(ANCHOR, binding), binding)).toEqual({
      ok: true,
      anchorId: ANCHOR,
    });
  });
  it.each([
    ['otra cuenta', ['admin-2', 'filtro']],
    ['otro filtro', ['admin-1', 'otro']],
    ['sin filtro', ['admin-1']],
  ])('%s: inválido', (_name, other) => {
    expect(cursor.decode(cursor.encode(ANCHOR, binding), other)).toEqual({
      ok: false,
    });
  });
  it('no cruza recursos', () => {
    const other = new AdminPageCursor(secret, 'units');
    expect(cursor.decode(other.encode(ANCHOR, binding), binding)).toEqual({
      ok: false,
    });
  });
  it('no cruza claves', () => {
    const other = new AdminPageCursor(Buffer.alloc(32, 8), 'terms');
    expect(cursor.decode(other.encode(ANCHOR, binding), binding)).toEqual({
      ok: false,
    });
  });
  it.each(['', 'abc', 'a.b.c', 'x'.repeat(513), '%%%.%%%'])(
    'cursor mal formado %j: inválido',
    (bad) => {
      expect(cursor.decode(bad, binding)).toEqual({ ok: false });
    },
  );
  it('alterado: inválido', () => {
    const good = cursor.encode(ANCHOR, binding);
    expect(cursor.decode(good + 'x', binding)).toEqual({ ok: false });
    expect(cursor.decode('A' + good.slice(1), binding)).toEqual({ ok: false });
  });
  it('rechaza claves cortas y recursos mal nombrados', () => {
    expect(() => new AdminPageCursor(Buffer.alloc(16), 'terms')).toThrow();
    expect(() => new AdminPageCursor(secret, 'Terms!')).toThrow();
  });
});
