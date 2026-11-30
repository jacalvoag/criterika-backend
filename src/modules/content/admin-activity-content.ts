import { normalizeWordText } from '../minigames/word-normalization.js';
import type { MinigameType } from '../minigames/minigame-type.js';
import {
  codePoints,
  isPlainObject,
  UUID_PATTERN,
} from '../security/admin-request.js';
import type { ProblemDetailError } from '../security/admin-write-executor.js';

export interface PairContent {
  id: string;
  izquierda: string;
  derecha: string;
}
export interface QuestionOptionContent {
  id: string;
  texto: string;
}
export interface QuestionContent {
  id: string;
  enunciado: string;
  opciones: QuestionOptionContent[];
  opcionCorrectaId: string;
  explicacion: string;
  pista: string | null;
}
export interface WordContent {
  id: string;
  palabra: string;
  pista: string;
}
export interface BoardSize {
  filas: number;
  columnas: number;
}
export type ActivityContent =
  | { tipo: 'MEMORAMA'; parejas: PairContent[] }
  | { tipo: 'RELACIONAR'; parejas: PairContent[] }
  | { tipo: 'PREGUNTAS'; preguntas: QuestionContent[] }
  | { tipo: 'SOPA_LETRAS'; palabras: WordContent[]; tablero: BoardSize }
  | { tipo: 'CRUCIGRAMA'; palabras: WordContent[]; tablero: BoardSize };

export type ActivityCriteria =
  | { tipo: 'MEMORAMA'; erroresPorPareja: number }
  | { tipo: 'PREGUNTAS'; porcentajeMinimo: number }
  | { tipo: 'CRUCIGRAMA'; comprobacionesIncorrectasPermitidas: number }
  | { tipo: 'RELACIONAR'; erroresPermitidos: number }
  | { tipo: 'SOPA_LETRAS' };

/** 400 means the shape is wrong; 422 carries one error per rule that failed. */
export type ContentParsed<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'INVALID_REQUEST' }
  | { ok: false; reason: 'VALIDATION_FAILED'; errors: ProblemDetailError[] };

const SHAPE = { ok: false, reason: 'INVALID_REQUEST' } as const;
class Shape extends Error {}
const fail = (): never => {
  throw new Shape('shape');
};

class Collector {
  readonly errors: ProblemDetailError[] = [];
  add(path: string, code: string, message: string) {
    if (this.errors.length < 50) this.errors.push({ path, code, message });
  }
}

function exactKeys(value: unknown, keys: readonly string[]) {
  if (!isPlainObject(value)) return fail();
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((k) => own.includes(k))) fail();
  return value;
}
const str = (value: unknown): string =>
  typeof value === 'string' ? value : (fail() as never);
const int = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value)
    ? value
    : (fail() as never);
const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : (fail() as never);

function text(
  c: Collector,
  path: string,
  value: unknown,
  max: number,
  min = 1,
): string {
  const s = str(value);
  const n = codePoints(s);
  if (s.includes('\0') || s.trim().length === 0 || n < min || n > max)
    c.add(path, 'INVALID_TEXT', `Texto de 1 a ${max} caracteres, no vacío.`);
  return s;
}
function uuid(c: Collector, path: string, value: unknown): string {
  const s = str(value);
  if (!UUID_PATTERN.test(s))
    c.add(path, 'INVALID_ID', 'Identificador inválido.');
  return s.toLowerCase();
}
function size(
  c: Collector,
  path: string,
  value: unknown,
  min: number,
  max: number,
) {
  const items = list(value);
  if (items.length < min || items.length > max)
    c.add(path, 'INVALID_COUNT', `Debe tener de ${min} a ${max} elementos.`);
  return items;
}
function unique(c: Collector, path: string, ids: string[]) {
  if (new Set(ids).size !== ids.length)
    c.add(path, 'DUPLICATE_IDS', 'Los identificadores deben ser únicos.');
}
function range(
  c: Collector,
  path: string,
  value: unknown,
  min: number,
  max: number,
) {
  const n = int(value);
  if (n < min || n > max)
    c.add(path, 'OUT_OF_RANGE', `Debe estar entre ${min} y ${max}.`);
  return n;
}

function pairs(c: Collector, raw: unknown, max: number): PairContent[] {
  const items = size(c, 'contenido/parejas', raw, 2, 12);
  const out = items.map((item, i) => {
    const p = exactKeys(item, ['id', 'izquierda', 'derecha']);
    const base = `contenido/parejas/${i}`;
    return {
      id: uuid(c, `${base}/id`, p.id),
      izquierda: text(c, `${base}/izquierda`, p.izquierda, max),
      derecha: text(c, `${base}/derecha`, p.derecha, max),
    };
  });
  unique(
    c,
    'contenido/parejas',
    out.map((p) => p.id),
  );
  return out;
}

function questions(c: Collector, raw: unknown): QuestionContent[] {
  const items = size(c, 'contenido/preguntas', raw, 1, 30);
  const out = items.map((item, i) => {
    const q = exactKeys(item, [
      'id',
      'enunciado',
      'opciones',
      'opcionCorrectaId',
      'explicacion',
      'pista',
    ]);
    const base = `contenido/preguntas/${i}`;
    const options = size(c, `${base}/opciones`, q.opciones, 2, 6).map(
      (option, j) => {
        const o = exactKeys(option, ['id', 'texto']);
        return {
          id: uuid(c, `${base}/opciones/${j}/id`, o.id),
          texto: text(c, `${base}/opciones/${j}/texto`, o.texto, 500),
        };
      },
    );
    unique(
      c,
      `${base}/opciones`,
      options.map((o) => o.id),
    );
    const correct = uuid(c, `${base}/opcionCorrectaId`, q.opcionCorrectaId);
    if (!options.some((o) => o.id === correct))
      c.add(
        `${base}/opcionCorrectaId`,
        'CORRECT_OPTION_UNKNOWN',
        'La opción correcta debe pertenecer a las opciones.',
      );
    let hint: string | null = null;
    if (q.pista !== null) {
      hint = str(q.pista);
      if (hint.includes('\0') || codePoints(hint) > 500)
        c.add(`${base}/pista`, 'INVALID_TEXT', 'La pista admite hasta 500.');
    }
    return {
      id: uuid(c, `${base}/id`, q.id),
      enunciado: text(c, `${base}/enunciado`, q.enunciado, 2000),
      opciones: options,
      opcionCorrectaId: correct,
      explicacion: text(c, `${base}/explicacion`, q.explicacion, 2000),
      pista: hint,
    };
  });
  unique(
    c,
    'contenido/preguntas',
    out.map((q) => q.id),
  );
  return out;
}

function board(
  c: Collector,
  raw: unknown,
  min: number,
): { palabras: WordContent[]; tablero: BoardSize } {
  const b = raw as Record<string, unknown>;
  const items = size(c, 'contenido/palabras', b.palabras, min, 20);
  const palabras = items.map((item, i) => {
    const w = exactKeys(item, ['id', 'palabra', 'pista']);
    const base = `contenido/palabras/${i}`;
    const word = text(c, `${base}/palabra`, w.palabra, 60, 2);
    if (!/^[A-ZÑ]{2,20}$/.test(normalizeWordText(word)))
      c.add(
        `${base}/palabra`,
        'INVALID_WORD',
        'La palabra normalizada debe tener de 2 a 20 letras.',
      );
    return {
      id: uuid(c, `${base}/id`, w.id),
      palabra: word,
      pista: text(c, `${base}/pista`, w.pista, 2000),
    };
  });
  unique(
    c,
    'contenido/palabras',
    palabras.map((w) => w.id),
  );
  const normalized = palabras.map((w) => normalizeWordText(w.palabra));
  if (new Set(normalized).size !== normalized.length)
    c.add(
      'contenido/palabras',
      'DUPLICATE_WORDS',
      'Las palabras no pueden repetirse tras normalizarlas.',
    );
  const t = exactKeys(b.tablero, ['filas', 'columnas']);
  return {
    palabras,
    tablero: {
      filas: range(c, 'contenido/tablero/filas', t.filas, 2, 20),
      columnas: range(c, 'contenido/tablero/columnas', t.columnas, 2, 20),
    },
  };
}

const CONTENT_KEYS: Record<MinigameType, readonly string[]> = {
  MEMORAMA: ['tipo', 'parejas'],
  RELACIONAR: ['tipo', 'parejas'],
  PREGUNTAS: ['tipo', 'preguntas'],
  SOPA_LETRAS: ['tipo', 'palabras', 'tablero'],
  CRUCIGRAMA: ['tipo', 'palabras', 'tablero'],
};
const TYPES = Object.keys(CONTENT_KEYS) as MinigameType[];
const isType = (v: unknown): v is MinigameType =>
  typeof v === 'string' && (TYPES as string[]).includes(v);

function typeOf(value: unknown): MinigameType {
  if (!isPlainObject(value) || !isType(value.tipo)) return fail();
  return value.tipo;
}

function contentOf(c: Collector, value: unknown): ActivityContent {
  const tipo = typeOf(value);
  const v = exactKeys(value, CONTENT_KEYS[tipo]);
  switch (tipo) {
    case 'MEMORAMA':
      return { tipo, parejas: pairs(c, v.parejas, 300) };
    case 'RELACIONAR':
      return { tipo, parejas: pairs(c, v.parejas, 500) };
    case 'PREGUNTAS':
      return { tipo, preguntas: questions(c, v.preguntas) };
    case 'SOPA_LETRAS':
      return { tipo, ...board(c, v, 1) };
    case 'CRUCIGRAMA':
      return { tipo, ...board(c, v, 2) };
  }
}

const CRITERIA_FIELD = {
  MEMORAMA: ['erroresPorPareja', 1, 5],
  PREGUNTAS: ['porcentajeMinimo', 1, 100],
  CRUCIGRAMA: ['comprobacionesIncorrectasPermitidas', 1, 10],
  RELACIONAR: ['erroresPermitidos', 1, 20],
} as const;

function criteriaOf(c: Collector, value: unknown): ActivityCriteria {
  const tipo = typeOf(value);
  if (tipo === 'SOPA_LETRAS') {
    exactKeys(value, ['tipo']);
    return { tipo };
  }
  const [field, min, max] = CRITERIA_FIELD[tipo];
  const v = exactKeys(value, ['tipo', field]);
  return {
    tipo,
    [field]: range(c, `criterio/${field}`, v[field], min, max),
  } as ActivityCriteria;
}

function run<T>(body: (c: Collector) => T): ContentParsed<T> {
  const c = new Collector();
  try {
    const value = body(c);
    return c.errors.length > 0
      ? { ok: false, reason: 'VALIDATION_FAILED', errors: c.errors }
      : { ok: true, value };
  } catch (error) {
    if (error instanceof Shape) return SHAPE;
    throw error;
  }
}

/** Instructions: 1 to 2000 characters, not blank. */
const instructions = (c: Collector, value: unknown) =>
  text(c, 'instrucciones', value, 2000);

export interface ActivityInput {
  instrucciones: string;
  contenido: ActivityContent;
  criterio: ActivityCriteria;
}

/** ActivityInput: the three fields, with the same `tipo` in content and criteria. */
export function parseActivityInput(
  body: unknown,
): ContentParsed<ActivityInput> {
  return run((c) => {
    const b = exactKeys(body, ['instrucciones', 'contenido', 'criterio']);
    const result = {
      instrucciones: instructions(c, b.instrucciones),
      contenido: contentOf(c, b.contenido),
      criterio: criteriaOf(c, b.criterio),
    };
    if (result.contenido.tipo !== result.criterio.tipo)
      c.add(
        'criterio/tipo',
        'TYPE_MISMATCH',
        'El criterio debe ser del tipo del contenido.',
      );
    return result;
  });
}

export type ActivityChanges = Partial<ActivityInput>;

/**
 * ActivityUpdate: at least one field. Content and criteria sent together must
 * share a type; whether a single one matches the activity's current type is
 * checked against the stored activity with `updateTypeErrors`.
 */
export function parseActivityUpdate(
  body: unknown,
): ContentParsed<ActivityChanges> {
  return run((c) => {
    if (!isPlainObject(body)) return fail();
    const keys = Object.keys(body);
    const allowed = ['instrucciones', 'contenido', 'criterio'];
    if (keys.length === 0 || keys.some((k) => !allowed.includes(k))) fail();
    const out: ActivityChanges = {};
    if (Object.hasOwn(body, 'instrucciones'))
      out.instrucciones = instructions(c, body.instrucciones);
    if (Object.hasOwn(body, 'contenido'))
      out.contenido = contentOf(c, body.contenido);
    if (Object.hasOwn(body, 'criterio'))
      out.criterio = criteriaOf(c, body.criterio);
    if (
      out.contenido &&
      out.criterio &&
      out.contenido.tipo !== out.criterio.tipo
    )
      c.add(
        'criterio/tipo',
        'TYPE_MISMATCH',
        'El criterio debe ser del tipo del contenido.',
      );
    return out;
  });
}

/** A content or criteria sent alone must keep the activity's type; together they may change it. */
export function updateTypeErrors(
  changes: ActivityChanges,
  currentType: MinigameType,
): ProblemDetailError[] {
  if (changes.contenido && changes.criterio) return [];
  const sent = changes.contenido ?? changes.criterio;
  return sent && sent.tipo !== currentType
    ? [
        {
          path: changes.contenido ? 'contenido/tipo' : 'criterio/tipo',
          code: 'TYPE_MISMATCH',
          message:
            'Para cambiar el tipo hay que enviar contenido y criterio juntos.',
        },
      ]
    : [];
}

/** Stored JSON back to typed values; null when it no longer satisfies the rules. */
export function readStoredContent(value: unknown): ActivityContent | null {
  const parsed = run((c) => contentOf(c, value));
  return parsed.ok ? parsed.value : null;
}
export function readStoredCriteria(value: unknown): ActivityCriteria | null {
  const parsed = run((c) => criteriaOf(c, value));
  return parsed.ok ? parsed.value : null;
}
