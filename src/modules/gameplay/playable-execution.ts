import { createHmac, randomBytes } from 'node:crypto';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { publicCriteria } from '../content/level-preview.js';
import { parseRegistrationId } from '../auth/registration-request.js';
import type { CurrentExecutionRow } from './repositories/gameplay.rows.js';

export function newExecutionState() {
  return { seed: randomBytes(32).toString('hex') };
}

function invalid(): never {
  throw new PersistenceInvariantError(
    'Contenido o ejecución publicados inconsistentes.',
  );
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
}
function arr(value: unknown, min = 0, max = 30): unknown[] {
  return Array.isArray(value) && value.length >= min && value.length <= max
    ? value
    : invalid();
}
function text(value: unknown, max = 2000, min = 1) {
  if (typeof value !== 'string') return invalid();
  const length = Array.from(value).length;
  return length >= min && length <= max ? value : invalid();
}
function integer(value: unknown, min: number, max: number) {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : invalid();
}
function uuid(value: unknown) {
  const parsed = parseRegistrationId(value);
  return parsed.ok ? parsed.value : invalid();
}
function unique(ids: readonly string[]) {
  if (new Set(ids).size !== ids.length) invalid();
}
function derivedId(seed: string, label: string) {
  const bytes = createHmac('sha256', Buffer.from(seed, 'hex'))
    .update(label)
    .digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const raw = bytes.subarray(0, 16).toString('hex');
  return [
    raw.slice(0, 8),
    raw.slice(8, 12),
    raw.slice(12, 16),
    raw.slice(16, 20),
    raw.slice(20),
  ].join('-');
}
function byId(a: { id: string }, b: { id: string }) {
  return a.id.localeCompare(b.id);
}

export function executionFacts(row: CurrentExecutionRow) {
  const { definicion, actividad, ejecucion } = row;
  const { tipo } = definicion;
  const content = record(definicion.contenido);
  const state = record(ejecucion.estadoJuego);
  if (
    content.tipo !== tipo ||
    actividad.tipo !== tipo ||
    ejecucion.estado !== 'EN_CURSO'
  )
    return invalid();
  const criterio = publicCriteria(tipo, definicion.criterio);
  const base = {
    id: ejecucion.id,
    intentoId: ejecucion.intentoId,
    actividadId: actividad.actividadId,
    numero: integer(ejecucion.numero, 1, 3),
    esRecuperacion: ejecucion.numero > 1,
    instrucciones: text(definicion.instrucciones),
    errores: integer(ejecucion.errores, 0, Number.MAX_SAFE_INTEGER),
    criterio,
  };
  switch (tipo) {
    case 'MEMORAMA':
    case 'RELACIONAR': {
      const seed = text(state.seed, 64, 64);
      if (!/^[a-f0-9]{64}$/.test(seed)) return invalid();
      const pairs = arr(content.parejas, 2, 12).map((item) => {
        const pair = record(item);
        const pairId = uuid(pair.id);
        return {
          pairId,
          left: {
            id: derivedId(seed, 'left:' + pairId),
            texto: text(pair.izquierda, 500),
          },
          right: {
            id: derivedId(seed, 'right:' + pairId),
            texto: text(pair.derecha, 500),
          },
        };
      });
      unique(pairs.map((pair) => pair.pairId));
      if (tipo === 'MEMORAMA') {
        const tarjetas = pairs
          .flatMap(({ left, right }) => [left, right])
          .sort(byId);
        const parejasResueltas = arr(state.parejasResueltas ?? [], 0, 12).map(
          (pair) => arr(pair, 2, 2).map(uuid),
        );
        const definition = {
          tarjetas: pairs.flatMap(({ pairId, left, right }) => [
            { id: left.id, parejaId: pairId },
            { id: right.id, parejaId: pairId },
          ]),
        };
        return {
          tipo,
          state,
          definition,
          view: {
            ...base,
            tipo,
            tarjetas,
            parejasResueltas,
            erroresPermitidos: Number(criterio.erroresPorPareja) * pairs.length,
          },
        };
      }
      const definition = {
        parejas: pairs.map(({ left, right }) => ({
          izquierdaId: left.id,
          derechaId: right.id,
        })),
      };
      const asociacionesResueltas = arr(
        state.asociacionesResueltas ?? [],
        0,
        12,
      ).map((item) => {
        const entry = record(item);
        return {
          izquierdaId: uuid(entry.izquierdaId),
          derechaId: uuid(entry.derechaId),
        };
      });
      return {
        tipo,
        state,
        definition,
        view: {
          ...base,
          tipo,
          izquierda: pairs.map(({ left }) => left).sort(byId),
          derecha: pairs.map(({ right }) => right).sort(byId),
          asociacionesResueltas,
        },
      };
    }
    case 'PREGUNTAS': {
      const questions = arr(content.preguntas, 1, 30);
      const preguntasRespondidas = integer(
        state.preguntasRespondidas ?? 0,
        0,
        questions.length - 1,
      );
      const aciertos = integer(state.aciertos ?? 0, 0, preguntasRespondidas);
      const question = record(questions[preguntasRespondidas]);
      const opciones = arr(question.opciones, 2, 6).map((item) => {
        const option = record(item);
        return { id: uuid(option.id), texto: text(option.texto, 500) };
      });
      unique(opciones.map((option) => option.id));
      const preguntaActual = {
        id: uuid(question.id),
        enunciado: text(question.enunciado),
        opciones,
        pista: question.pista == null ? null : text(question.pista, 500, 0),
      };
      const opcionCorrectaId = uuid(question.opcionCorrectaId);
      if (!opciones.some((option) => option.id === opcionCorrectaId))
        return invalid();
      return {
        tipo,
        state,
        definition: {
          ...preguntaActual,
          opcionCorrectaId,
          explicacion: text(question.explicacion),
        },
        view: {
          ...base,
          tipo,
          preguntaActual,
          preguntasRespondidas,
          aciertos,
          totalPreguntas: questions.length,
          aciertosMinimos: Math.ceil(
            (Number(criterio.porcentajeMinimo) * questions.length) / 100,
          ),
        },
      };
    }
    case 'SOPA_LETRAS':
    case 'CRUCIGRAMA': {
      const words = arr(
        content.palabras,
        tipo === 'CRUCIGRAMA' ? 2 : 1,
        20,
      ).map((item) => {
        const word = record(item);
        return {
          id: uuid(word.id),
          texto: text(word.palabra, 60, 2),
          pista: text(word.pista),
        };
      });
      unique(words.map(({ id }) => id));
      const board = record(content.distribucion);
      if (board.tipo !== tipo) return invalid();
      const filas = integer(board.filas, 2, 20);
      const columnas = integer(board.columnas, 2, 20);
      const grid = arr(board.cuadricula, filas, filas).map((item) => {
        const line = text(item, columnas, columnas);
        if (!(tipo === 'SOPA_LETRAS' ? /^[A-ZÑ]+$/ : /^[A-ZÑ#]+$/).test(line))
          return invalid();
        return line;
      });
      const palabras = words.map(({ id, texto }) => ({ id, texto }));
      if (tipo === 'SOPA_LETRAS') {
        const encontradasIds = arr(
          state.encontradasIds ?? [],
          0,
          words.length,
        ).map(uuid);
        return {
          tipo,
          state,
          definition: { cuadricula: grid, palabras },
          view: {
            ...base,
            tipo,
            filas,
            columnas,
            cuadricula: grid,
            palabras: words.map(({ id, texto, pista }) => ({
              id,
              texto,
              definicion: pista,
            })),
            encontradasIds,
          },
        };
      }
      const locations = arr(board.ubicaciones, words.length, words.length).map(
        record,
      );
      unique(locations.map((location) => uuid(location.palabraId)));
      const pistas = words.map((word, index) => {
        const location = locations.find((item) => item.palabraId === word.id);
        if (!location) return invalid();
        const origin = record(location.inicio);
        const inicio = {
          fila: integer(origin.fila, 0, filas - 1),
          columna: integer(origin.columna, 0, columnas - 1),
        };
        const { orientacion } = location;
        if (orientacion !== 'HORIZONTAL' && orientacion !== 'VERTICAL')
          return invalid();
        const longitud = Array.from(
          text(location.textoNormalizado, 20, 2),
        ).length;
        if (
          orientacion === 'HORIZONTAL'
            ? inicio.columna + longitud > columnas
            : inicio.fila + longitud > filas
        )
          return invalid();
        return {
          id: word.id,
          numero: index + 1,
          pista: word.pista,
          inicio,
          orientacion,
          longitud,
        };
      });
      return {
        tipo,
        state,
        definition: { palabras },
        view: {
          ...base,
          tipo,
          filas,
          columnas,
          mascara: grid.map((line) => line.replace(/[A-ZÑ]/g, '.')),
          pistas,
          comprobacionesIncorrectas: base.errores,
        },
      };
    }
  }
}
