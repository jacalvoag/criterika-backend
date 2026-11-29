import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { evaluateMemory } from '../minigames/memory-evaluation.js';
import { decideMemoryExecution } from '../minigames/memory-execution-outcome.js';
import { evaluateMatch } from '../minigames/match-evaluation.js';
import { decideMatchExecution } from '../minigames/match-execution-outcome.js';
import { evaluateQuestion } from '../minigames/question-evaluation.js';
import { decideQuestionExecution } from '../minigames/question-execution-outcome.js';
import { evaluateWordSearch } from '../minigames/word-search-evaluation.js';
import { decideWordSearchExecution } from '../minigames/word-search-execution-outcome.js';
import { evaluateCrossword } from '../minigames/crossword-evaluation.js';
import { decideCrosswordExecution } from '../minigames/crossword-execution-outcome.js';
import type { ExecutionOutcome } from './activity-executions.js';
import type { GameAnswer } from './game-answer-input.js';
import type { executionFacts } from './playable-execution.js';

function outcome(
  result: { ok: true; resultadoEjecucion: ExecutionOutcome } | { ok: false },
) {
  if (!result.ok)
    throw new PersistenceInvariantError('Resultado de ejecución inválido.');
  return result.resultadoEjecucion;
}

export function evaluateGameAnswer(
  facts: ReturnType<typeof executionFacts>,
  answer: GameAnswer,
) {
  const { state } = facts;
  switch (facts.tipo) {
    case 'MEMORAMA': {
      if (answer.tipo !== facts.tipo) return null;
      const { view } = facts;
      const result = evaluateMemory(facts.definition, answer, view);
      if (!result.ok) return null;
      const { feedback } = result;
      const parejasResueltas = feedback.correcta
        ? [...view.parejasResueltas, feedback.tarjetasIds]
        : view.parejasResueltas;
      const errores = view.errores + Number(!feedback.correcta);
      const status = outcome(
        decideMemoryExecution(
          {
            errores,
            parejasResueltas: parejasResueltas.length,
            totalParejas: view.tarjetas.length / 2,
          },
          Number(view.criterio.erroresPorPareja),
        ),
      );
      return {
        status,
        errores,
        feedback,
        state: { ...state, parejasResueltas },
      };
    }
    case 'RELACIONAR': {
      if (answer.tipo !== facts.tipo) return null;
      const { view } = facts;
      const result = evaluateMatch(facts.definition, answer, view);
      if (!result.ok) return null;
      const { feedback } = result;
      const asociacionesResueltas = feedback.correcta
        ? [
            ...view.asociacionesResueltas,
            { izquierdaId: answer.izquierdaId, derechaId: answer.derechaId },
          ]
        : view.asociacionesResueltas;
      const errores = view.errores + Number(!feedback.correcta);
      const status = outcome(
        decideMatchExecution(
          {
            errores,
            asociacionesResueltas: asociacionesResueltas.length,
            totalParejas: view.izquierda.length,
          },
          Number(view.criterio.erroresPermitidos),
        ),
      );
      return {
        status,
        errores,
        feedback,
        state: { ...state, asociacionesResueltas },
      };
    }
    case 'PREGUNTAS': {
      if (answer.tipo !== facts.tipo) return null;
      const { view } = facts;
      const result = evaluateQuestion(facts.definition, answer);
      if (!result.ok) return null;
      const { feedback } = result;
      const aciertos = view.aciertos + Number(feedback.correcta);
      const preguntasRespondidas = view.preguntasRespondidas + 1;
      const errores = view.errores + Number(!feedback.correcta);
      const status =
        preguntasRespondidas === view.totalPreguntas
          ? outcome(
              decideQuestionExecution(
                { aciertos, totalPreguntas: view.totalPreguntas },
                Number(view.criterio.porcentajeMinimo),
              ),
            )
          : 'EN_CURSO';
      return {
        status,
        errores,
        feedback,
        state: { ...state, aciertos, preguntasRespondidas },
      };
    }
    case 'SOPA_LETRAS': {
      if (answer.tipo !== facts.tipo) return null;
      const { view } = facts;
      const result = evaluateWordSearch(facts.definition, answer, view);
      if (!result.ok) return null;
      const { feedback } = result;
      const encontradasIds = feedback.palabraId
        ? [...view.encontradasIds, feedback.palabraId]
        : view.encontradasIds;
      const errores = view.errores + Number(!feedback.correcta);
      const status = outcome(
        decideWordSearchExecution({
          encontradas: encontradasIds.length,
          totalPalabras: view.palabras.length,
        }),
      );
      return { status, errores, feedback, state: { ...state, encontradasIds } };
    }
    case 'CRUCIGRAMA': {
      if (answer.tipo !== facts.tipo) return null;
      const { view } = facts;
      const result = evaluateCrossword(facts.definition, answer);
      if (!result.ok) return null;
      const { feedback } = result;
      const errores = view.errores + Number(!feedback.correcta);
      const status = outcome(
        decideCrosswordExecution(
          {
            comprobacionesIncorrectas: errores,
            ultimaComprobacionCorrecta: feedback.correcta,
          },
          Number(view.criterio.comprobacionesIncorrectasPermitidas),
        ),
      );
      return { status, errores, feedback, state };
    }
  }
}
