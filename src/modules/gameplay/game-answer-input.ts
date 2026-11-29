import { parseRegistrationId } from '../auth/registration-request.js';

function exact<Key extends string>(
  value: unknown,
  ...keys: Key[]
): value is Record<Key, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function idOf(value: unknown) {
  const id = parseRegistrationId(value);
  return id.ok ? id.value : null;
}

function coordinate(value: unknown) {
  if (!exact(value, 'fila', 'columna')) return null;
  const { fila, columna } = value;
  if (
    typeof fila !== 'number' ||
    typeof columna !== 'number' ||
    !Number.isInteger(fila) ||
    !Number.isInteger(columna) ||
    fila < 0 ||
    fila > 19 ||
    columna < 0 ||
    columna > 19
  )
    return null;
  return { fila, columna };
}

export function parseGameAnswer(value: unknown) {
  if (!value || typeof value !== 'object' || !('tipo' in value)) return null;
  const { tipo } = value;
  switch (tipo) {
    case 'MEMORAMA': {
      if (
        !exact(value, 'tipo', 'tarjetasIds') ||
        !Array.isArray(value.tarjetasIds) ||
        value.tarjetasIds.length !== 2
      )
        return null;
      const [first, second] = value.tarjetasIds.map(idOf);
      return first && second && first !== second
        ? { tipo, tarjetasIds: [first, second] }
        : null;
    }
    case 'RELACIONAR': {
      if (!exact(value, 'tipo', 'izquierdaId', 'derechaId')) return null;
      const izquierdaId = idOf(value.izquierdaId);
      const derechaId = idOf(value.derechaId);
      return izquierdaId && derechaId ? { tipo, izquierdaId, derechaId } : null;
    }
    case 'PREGUNTAS': {
      if (!exact(value, 'tipo', 'preguntaId', 'opcionId')) return null;
      const preguntaId = idOf(value.preguntaId);
      const opcionId = idOf(value.opcionId);
      return preguntaId && opcionId ? { tipo, preguntaId, opcionId } : null;
    }
    case 'SOPA_LETRAS': {
      if (!exact(value, 'tipo', 'inicio', 'fin')) return null;
      const inicio = coordinate(value.inicio);
      const fin = coordinate(value.fin);
      return inicio && fin ? { tipo, inicio, fin } : null;
    }
    case 'CRUCIGRAMA': {
      if (
        !exact(value, 'tipo', 'respuestas') ||
        !Array.isArray(value.respuestas) ||
        value.respuestas.length < 2 ||
        value.respuestas.length > 20
      )
        return null;
      const respuestas: { palabraId: string; texto: string }[] = [];
      for (const entry of value.respuestas as unknown[]) {
        if (
          !exact(entry, 'palabraId', 'texto') ||
          typeof entry.texto !== 'string' ||
          Array.from(entry.texto).length > 60
        )
          return null;
        const palabraId = idOf(entry.palabraId);
        if (!palabraId) return null;
        respuestas.push({ palabraId, texto: entry.texto });
      }
      return { tipo, respuestas };
    }
    default:
      return null;
  }
}

export type GameAnswer = NonNullable<ReturnType<typeof parseGameAnswer>>;
