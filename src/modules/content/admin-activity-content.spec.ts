import { randomUUID } from 'node:crypto';
import {
  parseActivityInput,
  parseActivityUpdate,
  readStoredContent,
  readStoredCriteria,
} from './admin-activity-content.js';

const id = () => randomUUID();
const pair = () => ({ id: id(), izquierda: 'A', derecha: 'B' });
const word = (palabra: string) => ({ id: id(), palabra, pista: 'Pista' });
const question = () => {
  const [a, b] = [id(), id()];
  return {
    id: id(),
    enunciado: '¿Qué es?',
    opciones: [
      { id: a, texto: 'Uno' },
      { id: b, texto: 'Dos' },
    ],
    opcionCorrectaId: a,
    explicacion: 'Porque sí.',
    pista: null,
  };
};
const valid = {
  MEMORAMA: {
    instrucciones: 'Juega',
    contenido: { tipo: 'MEMORAMA', parejas: [pair(), pair()] },
    criterio: { tipo: 'MEMORAMA', erroresPorPareja: 2 },
  },
  RELACIONAR: {
    instrucciones: 'Une',
    contenido: { tipo: 'RELACIONAR', parejas: [pair(), pair()] },
    criterio: { tipo: 'RELACIONAR', erroresPermitidos: 3 },
  },
  PREGUNTAS: {
    instrucciones: 'Responde',
    contenido: { tipo: 'PREGUNTAS', preguntas: [question()] },
    criterio: { tipo: 'PREGUNTAS', porcentajeMinimo: 80 },
  },
  SOPA_LETRAS: {
    instrucciones: 'Busca',
    contenido: {
      tipo: 'SOPA_LETRAS',
      palabras: [word('Ética')],
      tablero: { filas: 6, columnas: 6 },
    },
    criterio: { tipo: 'SOPA_LETRAS' },
  },
  CRUCIGRAMA: {
    instrucciones: 'Completa',
    contenido: {
      tipo: 'CRUCIGRAMA',
      palabras: [word('Norma'), word('Ley')],
      tablero: { filas: 8, columnas: 8 },
    },
    criterio: { tipo: 'CRUCIGRAMA', comprobacionesIncorrectasPermitidas: 3 },
  },
} as const;
const clone = <T>(v: T): T => structuredClone(v);
const codes = (r: ReturnType<typeof parseActivityInput>) =>
  r.ok || r.reason === 'INVALID_REQUEST' ? [] : r.errors.map((e) => e.code);

describe('contenido y criterio de actividades administrativas', () => {
  it.each(Object.entries(valid))(
    'acepta una actividad %s completa',
    (_t, body) => {
      const parsed = parseActivityInput(clone(body));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(readStoredContent(parsed.value.contenido)).toEqual(
          parsed.value.contenido,
        );
        expect(readStoredCriteria(parsed.value.criterio)).toEqual(
          parsed.value.criterio,
        );
      }
    },
  );

  it.each([
    ['no es objeto', null],
    ['campo desconocido', { ...clone(valid.MEMORAMA), extra: 1 }],
    [
      'falta el criterio',
      { instrucciones: 'x', contenido: clone(valid.MEMORAMA.contenido) },
    ],
    [
      'tipo desconocido',
      { ...clone(valid.MEMORAMA), contenido: { tipo: 'OTRO' } },
    ],
    [
      'campo extra en una pareja',
      {
        ...clone(valid.MEMORAMA),
        contenido: { tipo: 'MEMORAMA', parejas: [{ ...pair(), x: 1 }, pair()] },
      },
    ],
    [
      'instrucciones no es texto',
      { ...clone(valid.MEMORAMA), instrucciones: 5 },
    ],
    [
      'filas no entero',
      {
        ...clone(valid.SOPA_LETRAS),
        contenido: {
          ...clone(valid.SOPA_LETRAS.contenido),
          tablero: { filas: 6.5, columnas: 6 },
        },
      },
    ],
  ])('forma incorrecta (%s) es 400', (_n, body) => {
    expect(parseActivityInput(body)).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
  });

  it('reglas de contenido son 422 con una ruta y un código por cada una', () => {
    const body = clone(valid.PREGUNTAS) as unknown as {
      contenido: { preguntas: { opcionCorrectaId: string }[] };
    };
    body.contenido.preguntas[0].opcionCorrectaId = id();
    expect(codes(parseActivityInput(body))).toEqual(['CORRECT_OPTION_UNKNOWN']);
    const memo = clone(valid.MEMORAMA) as any;
    memo.contenido.parejas = [pair()];
    expect(codes(parseActivityInput(memo))).toEqual(['INVALID_COUNT']);
    memo.contenido.parejas = [pair(), { ...pair() }];
    memo.contenido.parejas[1].id = memo.contenido.parejas[0].id;
    expect(codes(parseActivityInput(memo))).toEqual(['DUPLICATE_IDS']);
    const mismatch = {
      ...clone(valid.MEMORAMA),
      criterio: clone(valid.RELACIONAR.criterio),
    };
    expect(codes(parseActivityInput(mismatch))).toEqual(['TYPE_MISMATCH']);
    const blank = { ...clone(valid.MEMORAMA), instrucciones: '   ' };
    expect(codes(parseActivityInput(blank))).toEqual(['INVALID_TEXT']);
    const crit = {
      ...clone(valid.MEMORAMA),
      criterio: { tipo: 'MEMORAMA', erroresPorPareja: 6 },
    };
    expect(codes(parseActivityInput(crit))).toEqual(['OUT_OF_RANGE']);
  });

  it('las palabras de tablero se normalizan: repetidas tras normalizar, demasiado largas o sin letras son 422', () => {
    const base = clone(valid.CRUCIGRAMA) as any;
    base.contenido.palabras = [word('Ética'), word('ETICA')];
    expect(codes(parseActivityInput(base))).toEqual(['DUPLICATE_WORDS']);
    base.contenido.palabras = [word('a'.repeat(21)), word('Ley')];
    expect(codes(parseActivityInput(base))).toEqual(['INVALID_WORD']);
    base.contenido.palabras = [word('12'), word('Ley')];
    expect(codes(parseActivityInput(base))).toEqual(['INVALID_WORD']);
    base.contenido.palabras = [word('Ley')];
    expect(codes(parseActivityInput(base))).toEqual(['INVALID_COUNT']);
    base.contenido.palabras = [word('Ley'), word('Norma')];
    base.contenido.tablero = { filas: 21, columnas: 1 };
    expect(codes(parseActivityInput(base))).toEqual([
      'OUT_OF_RANGE',
      'OUT_OF_RANGE',
    ]);
  });

  it('actualizar: al menos un campo; contenido o criterio solos deben ser del tipo actual; juntos pueden cambiarlo', () => {
    expect(parseActivityUpdate({}, 'MEMORAMA')).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
    expect(parseActivityUpdate({ tipo: 'X' }, 'MEMORAMA')).toEqual({
      ok: false,
      reason: 'INVALID_REQUEST',
    });
    expect(parseActivityUpdate({ instrucciones: 'Nuevo' }, 'MEMORAMA').ok).toBe(
      true,
    );
    expect(
      parseActivityUpdate(
        { contenido: clone(valid.MEMORAMA.contenido) },
        'MEMORAMA',
      ).ok,
    ).toBe(true);
    const alone = parseActivityUpdate(
      { contenido: clone(valid.RELACIONAR.contenido) },
      'MEMORAMA',
    );
    expect(
      !alone.ok &&
        alone.reason === 'VALIDATION_FAILED' &&
        alone.errors[0]?.code,
    ).toBe('TYPE_MISMATCH');
    const both = parseActivityUpdate(
      {
        contenido: clone(valid.RELACIONAR.contenido),
        criterio: clone(valid.RELACIONAR.criterio),
      },
      'MEMORAMA',
    );
    expect(both.ok).toBe(true);
    const crossed = parseActivityUpdate(
      {
        contenido: clone(valid.RELACIONAR.contenido),
        criterio: clone(valid.MEMORAMA.criterio),
      },
      'MEMORAMA',
    );
    expect(crossed.ok).toBe(false);
  });

  it('lo almacenado que ya no cumple las reglas se descarta', () => {
    expect(readStoredContent({ tipo: 'MEMORAMA', parejas: [] })).toBeNull();
    expect(
      readStoredContent({
        tipo: 'MEMORAMA',
        parejas: [pair(), pair()],
        distribucion: {},
      }),
    ).toBeNull();
    expect(readStoredCriteria({ tipo: 'SOPA_LETRAS', x: 1 })).toBeNull();
  });
});
