import {
  MAX_MATCHABLE_VERSION,
  parseDraftIfMatch,
  parseLegalDraftBody,
} from './admin-legal-draft-request.js';

const markdown = 'x'.repeat(50);
const terms = () => ({
  tipo: 'TERMINOS',
  version: '2026.1',
  contenidoMarkdown: markdown,
  tipoCambio: 'EDITORIAL',
  finalidades: [],
});
const notice = (finalidades: unknown[] = []) => ({
  ...terms(),
  tipo: 'AVISO_PRIVACIDAD',
  finalidades,
});
const purpose = (extra: Record<string, unknown> = {}) => ({
  id: 'analitica_basica',
  descripcion: 'Descripción ficticia',
  necesaria: true,
  ...extra,
});
const bad = (value: unknown, reason: string) =>
  expect(parseLegalDraftBody(value)).toEqual({ ok: false, reason });

describe('parseLegalDraftBody', () => {
  it('acepta términos y aviso y conserva los valores tal como llegaron', () => {
    const body = {
      ...notice([purpose({ descripcion: '  Ñ  😀 \r\n' })]),
      version: ' v1 ',
      contenidoMarkdown: ` # Título \r\n${'é'.repeat(60)}\n\n `,
    };
    const parsed = parseLegalDraftBody(body);
    expect(parsed).toEqual({ ok: true, value: body });
    expect(parseLegalDraftBody(terms())).toEqual({
      ok: true,
      value: terms(),
    });
  });

  it('estructura incorrecta: 400', () => {
    for (const value of [
      null,
      undefined,
      'texto',
      [],
      [terms()],
      {},
      Object.assign(Object.create({ heredado: 1 }), terms()),
    ])
      bad(value, 'INVALID_REQUEST');
    for (const field of Object.keys(terms())) {
      const { [field]: _omitted, ...rest } = terms() as Record<string, unknown>;
      bad(rest, 'INVALID_REQUEST');
    }
    for (const extra of [
      'id',
      'publicadoEn',
      'sha256',
      'versionRecurso',
      'vigente',
      'requiereAceptacion',
      'autor',
      'fecha',
    ])
      bad({ ...terms(), [extra]: 'x' }, 'INVALID_REQUEST');
    for (const [field, value] of [
      ['tipo', 1],
      ['version', null],
      ['contenidoMarkdown', 5],
      ['tipoCambio', {}],
      ['finalidades', 'x'],
      ['finalidades', {}],
    ] as const)
      bad({ ...terms(), [field]: value }, 'INVALID_REQUEST');
  });

  it('finalidades con forma incorrecta: 400', () => {
    for (const item of [
      null,
      'x',
      [],
      {},
      { id: 'abc', descripcion: 'd' },
      purpose({ extra: 1 }),
      purpose({ id: 1 }),
      purpose({ descripcion: null }),
      purpose({ necesaria: 'true' }),
      purpose({ necesaria: 1 }),
    ])
      bad(notice([item]), 'INVALID_REQUEST');
  });

  it('valores fuera de reglas: 422', () => {
    for (const patch of [
      { tipo: 'OTRO' },
      { tipoCambio: 'OTRO' },
      { version: '' },
      { version: 'v'.repeat(41) },
      { version: 'a\0b' },
      { version: 'a\ud800' },
      { contenidoMarkdown: 'x'.repeat(49) },
      { contenidoMarkdown: 'x'.repeat(100001) },
      { contenidoMarkdown: `${'x'.repeat(60)}\0` },
      { contenidoMarkdown: `${'x'.repeat(60)}\udc00` },
    ])
      bad({ ...terms(), ...patch }, 'VALIDATION_FAILED');
    for (const item of [
      purpose({ necesaria: false }),
      purpose({ id: 'ab' }),
      purpose({ id: 'Analitica' }),
      purpose({ id: '1abc' }),
      purpose({ id: 'a'.repeat(65) }),
      purpose({ id: 'abc\n' }),
      purpose({ descripcion: '' }),
      purpose({ descripcion: 'd'.repeat(2001) }),
      purpose({ descripcion: 'd\0' }),
    ])
      bad(notice([item]), 'VALIDATION_FAILED');
    bad(
      notice([purpose(), purpose({ descripcion: 'otra' })]),
      'VALIDATION_FAILED',
    );
    bad({ ...terms(), finalidades: [purpose()] }, 'VALIDATION_FAILED');
  });

  it('cuenta puntos de código y no unidades UTF-16', () => {
    const max = '😀'.repeat(100000);
    expect(max.length).toBe(200000);
    expect(parseLegalDraftBody({ ...terms(), contenidoMarkdown: max }).ok).toBe(
      true,
    );
    bad({ ...terms(), contenidoMarkdown: max + '😀' }, 'VALIDATION_FAILED');
    expect(
      parseLegalDraftBody({ ...terms(), contenidoMarkdown: '😀'.repeat(50) })
        .ok,
    ).toBe(true);
    expect(
      parseLegalDraftBody({ ...terms(), contenidoMarkdown: '😀'.repeat(49) })
        .ok,
    ).toBe(false);
    expect(
      parseLegalDraftBody({ ...terms(), version: '😀'.repeat(40) }).ok,
    ).toBe(true);
    bad({ ...terms(), version: '😀'.repeat(41) }, 'VALIDATION_FAILED');
    expect(
      parseLegalDraftBody(notice([purpose({ descripcion: '😀'.repeat(2000) })]))
        .ok,
    ).toBe(true);
    bad(
      notice([purpose({ descripcion: '😀'.repeat(2001) })]),
      'VALIDATION_FAILED',
    );
  });

  it('30 finalidades con códigos únicos; 31 se rechaza', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => purpose({ id: `codigo_${i}0` }));
    expect(parseLegalDraftBody(notice(many(30))).ok).toBe(true);
    bad(notice(many(31)), 'VALIDATION_FAILED');
  });

  it('un valor de forma errónea tiene precedencia 400 sobre una regla rota', () => {
    bad({ ...terms(), tipo: 'OTRO', extra: 1 }, 'INVALID_REQUEST');
    bad(notice([purpose({ id: 'ab' }), 'x']), 'INVALID_REQUEST');
  });
});

describe('parseDraftIfMatch', () => {
  it('ausente: 428; formato ajeno al patrón fuerte: 400', () => {
    expect(parseDraftIfMatch(undefined)).toEqual({
      ok: false,
      reason: 'IF_MATCH_REQUIRED',
    });
    for (const value of [
      'W/"v1"',
      '*',
      '"v1", "v2"',
      '"v0"',
      '"v01"',
      '"1"',
      '"v-1"',
      ' "v1"',
      '"v1" ',
      '',
      ['"v1"'],
      1,
    ])
      expect(parseDraftIfMatch(value)).toEqual({
        ok: false,
        reason: 'INVALID_REQUEST',
      });
  });

  it('conserva la versión como bigint sin redondeo', () => {
    expect(parseDraftIfMatch('"v7"')).toEqual({ ok: true, value: 7n });
    const huge = '99999999999999999999999999';
    expect(parseDraftIfMatch(`"v${huge}"`)).toEqual({
      ok: true,
      value: BigInt(huge),
    });
    expect(MAX_MATCHABLE_VERSION).toBe(9007199254740991n);
  });
});
