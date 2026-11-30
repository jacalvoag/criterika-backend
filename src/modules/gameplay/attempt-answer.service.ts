import type { PoolClient } from 'pg';
import { idempotencyKeyExpired } from '../../database/idempotency-key-policy.js';
import type { IdempotencyStore } from '../../database/idempotency-store.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import type { PlayerGameLives } from '../economy/player-game-lives.module.js';
import type { PlayerLockedSession } from '../security/player-locked-session.module.js';
import {
  playerTransactionContext,
  type VerifiedPlayer,
} from '../security/player-session-verifier.js';
import { evaluateActivityExecutions } from './activity-executions.js';
import { resolveAttemptHeartbeat } from './attempt-heartbeat.js';
import type { AttemptRewardService } from './attempt-reward.service.js';
import { finishReservedAttempt } from './attempt-settlement.js';
import { readAttemptView } from './attempt-view.js';
import { evaluateGameAnswer } from './evaluate-game-answer.js';
import type { GameAnswer } from './game-answer-input.js';
import { evaluateLevelApproval } from './level-approval.js';
import { executionFacts, newExecutionState } from './playable-execution.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';

interface Dependencies {
  runner: Pick<TransactionRunner, 'run' | 'read'>;
  sessions: PlayerLockedSession;
  accounts: PlayerAccountAccessService;
  lives: PlayerGameLives;
  game: GameplayRepository;
  idempotency: Pick<IdempotencyStore, 'fingerprint'>;
  rewards: AttemptRewardService;
  clock?: () => Date;
}
type AnswerInput = {
  attemptId: string;
  executionId: string;
  key: string;
  requestId: string;
  answer: GameAnswer;
};
type AnswerError =
  | 'AUTHENTICATION_REQUIRED'
  | 'ACCOUNT_RESTRICTED'
  | 'RESOURCE_NOT_FOUND'
  | 'STATE_CONFLICT'
  | 'ATTEMPT_FINISHED'
  | 'EXECUTION_NOT_CURRENT'
  | 'ANSWER_ALREADY_CONFIRMED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VALIDATION_FAILED';
const rejected = (code: AnswerError) => ({ kind: 'rejected', code }) as const;

export class AttemptAnswerService {
  private readonly clock: () => Date;
  constructor(private readonly d: Dependencies) {
    this.clock = d.clock ?? (() => new Date());
  }

  execution(player: VerifiedPlayer, attemptId: string) {
    return this.d.runner.read(async (tx) => {
      const now = this.clock();
      if (!(await this.isActive(tx, player, now)))
        return rejected('AUTHENTICATION_REQUIRED');
      const attempt = await this.d.game.findOwnAttempt(
        tx,
        player.accountId,
        attemptId,
      );
      if (!attempt) return rejected('RESOURCE_NOT_FOUND');
      if (!resolveAttemptHeartbeat(attempt, now).ok)
        return rejected('ATTEMPT_FINISHED');
      if (
        !(
          await this.d.accounts.authorize(
            tx,
            player.accountId,
            'ONGOING_ATTEMPT',
            now,
          )
        ).ok
      )
        return rejected('ACCOUNT_RESTRICTED');
      const execution = await this.d.game.findCurrentExecution(tx, attempt.id);
      if (!execution)
        throw new PersistenceInvariantError('Falta la ejecución vigente.');
      return { kind: 'ok', view: executionFacts(execution).view } as const;
    });
  }

  answer(player: VerifiedPlayer, input: AnswerInput) {
    return this.d.runner.run(
      playerTransactionContext(player, input.requestId),
      async (tx) => {
        const { game, lives, sessions } = this.d;
        await sessions.lock(tx, player.accountId, player.sessionId);
        const state = await lives.lock(tx, player.accountId);
        const attempt = await game.lockOwnAttempt(
          tx,
          player.accountId,
          input.attemptId,
        );
        if (!(await this.isActive(tx, player, this.clock())))
          return rejected('AUTHENTICATION_REQUIRED');
        if (!attempt) return rejected('RESOURCE_NOT_FOUND');
        const execution = await game.lockExecution(
          tx,
          attempt.id,
          input.executionId,
        );
        const now = this.clock();
        if (!(await this.isActive(tx, player, now)))
          return rejected('AUTHENTICATION_REQUIRED');
        if (!execution) return rejected('EXECUTION_NOT_CURRENT');
        const playerId = player.accountId;
        if (await idempotencyKeyExpired(tx, input.key, now))
          return rejected('STATE_CONFLICT');
        const fingerprint = this.d.idempotency.fingerprint(
          {
            cuentaId: playerId,
            sesionId: player.sessionId,
            metodo: 'POST',
            ruta: `/api/v1/attempts/${attempt.id}/executions/${input.executionId}/answers`,
          },
          input.answer,
        );
        const previous = await game.findInteraction(
          tx,
          execution.ejecucion.id,
          input.key,
        );
        if (previous) {
          if (!previous.huellaSolicitud.equals(fingerprint))
            return rejected('IDEMPOTENCY_KEY_REUSED');
          if (now.getTime() - previous.registradaEn.getTime() >= 86_400_000)
            return rejected('STATE_CONFLICT');
          return {
            kind: 'ok',
            view: previous.evaluacion,
            replayed: true,
          } as const;
        }
        if (attempt.estado !== 'EN_CURSO') return rejected('ATTEMPT_FINISHED');
        if (!state)
          throw new PersistenceInvariantError('Estado de jugador ausente.');
        if (
          !(
            await this.d.accounts.authorize(
              tx,
              playerId,
              'ONGOING_ATTEMPT',
              now,
            )
          ).ok
        )
          return rejected('ACCOUNT_RESTRICTED');
        const heartbeat = resolveAttemptHeartbeat(attempt, now);
        if (!heartbeat.ok) {
          if (heartbeat.resolucion !== 'ABANDONADO_POR_TIMEOUT')
            throw new PersistenceInvariantError();
          await finishReservedAttempt(
            tx,
            game,
            lives,
            state,
            {
              intentoId: attempt.id,
              estado: 'ABANDONADO',
              motivoFinalizacion: 'TIMEOUT',
              finalizadoEn: heartbeat.finalizadoEn,
            },
            now,
          );
          return rejected('ATTEMPT_FINISHED');
        }

        if (
          execution.ejecucion.estado !== 'EN_CURSO' ||
          execution.actividad.estado !== 'EN_EJECUCION'
        )
          return rejected('EXECUTION_NOT_CURRENT');
        const facts = executionFacts(execution);
        if (
          facts.tipo === 'PREGUNTAS' &&
          input.answer.tipo === 'PREGUNTAS' &&
          facts.view.preguntaActual.id !== input.answer.preguntaId
        ) {
          // Only recognize a question previously answered in this execution.
          if (
            await game.hasAnsweredQuestion(
              tx,
              execution.ejecucion.id,
              input.answer.preguntaId,
            )
          )
            return rejected('ANSWER_ALREADY_CONFIRMED');
          return rejected('VALIDATION_FAILED');
        }
        const evaluated = evaluateGameAnswer(facts, input.answer);
        if (!evaluated) return rejected('VALIDATION_FAILED');

        await game.touchAttempt(tx, attempt.id, heartbeat.ultimaComunicacionEn);
        await game.updateExecution(tx, {
          ejecucionId: execution.ejecucion.id,
          errores: evaluated.errores,
          estadoJuego: evaluated.state,
          estado: evaluated.status,
          finalizadaEn: evaluated.status === 'EN_CURSO' ? null : now,
        });
        let updated = {
          ...attempt,
          ultimaComunicacionEn: heartbeat.ultimaComunicacionEn,
        };
        if (evaluated.status !== 'EN_CURSO') {
          const activity = evaluateActivityExecutions([
            ...execution.actividad.historial.slice(0, -1),
            evaluated.status,
          ]);
          if (!activity.ok)
            throw new PersistenceInvariantError(
              'Historial de ejecuciones inválido.',
            );
          const order =
            activity.estado === 'PENDIENTE_RECUPERACION'
              ? await game.takeNextPendingOrder(tx, attempt.id)
              : null;
          await game.updateAttemptActivity(tx, {
            actividadIntentoId: execution.actividad.id,
            estado: activity.estado,
            ordenPendiente: order,
          });
          const rows = await game.findAttemptActivities(tx, attempt.id);
          const level = evaluateLevelApproval(rows.map((row) => row.estado));
          if (!level.ok)
            throw new PersistenceInvariantError('Estado del nivel inválido.');
          if (level.estado === 'EN_CURSO') {
            const next = rows
              .filter((row) => row.ordenPendiente !== null)
              .sort((a, b) => a.ordenPendiente! - b.ordenPendiente!)[0];
            if (!next)
              throw new PersistenceInvariantError(
                'No existe la siguiente actividad.',
              );
            await game.insertExecution(tx, {
              actividadIntentoId: next.id,
              intentoId: attempt.id,
              numero: next.historial.length + 1,
              estadoJuego: newExecutionState(),
              iniciadaEn: now,
            });
          } else {
            const terminal = {
              estado: level.estado,
              motivoFinalizacion: level.motivoFinalizacion,
            };
            await finishReservedAttempt(
              tx,
              game,
              lives,
              state,
              {
                ...(level.estado === 'APROBADO'
                  ? {
                      estado: 'APROBADO',
                      motivoFinalizacion: 'TODAS_SUPERADAS',
                    }
                  : { estado: 'FALLIDO', motivoFinalizacion: 'TERCER_FALLO' }),
                intentoId: attempt.id,
                finalizadoEn: now,
              },
              now,
            );
            updated = { ...updated, ...terminal, finalizadoEn: now };
            if (level.estado === 'APROBADO')
              await this.d.rewards.grant(tx, updated, state, now);
          }
        }
        const view = {
          ejecucionEvaluadaId: execution.ejecucion.id,
          resultadoEjecucion: evaluated.status,
          errores: evaluated.errores,
          retroalimentacion: evaluated.feedback,
          intento: await readAttemptView(tx, game, updated),
        };
        await game.insertInteraction(tx, {
          ejecucionId: execution.ejecucion.id,
          claveIntencion: input.key,
          huellaSolicitud: fingerprint,
          respuesta: input.answer,
          evaluacion: view,
          registradaEn: now,
        });
        return { kind: 'ok', view, replayed: false } as const;
      },
    );
  }

  private isActive(tx: PoolClient, player: VerifiedPlayer, now: Date) {
    return this.d.sessions.isActive(
      tx,
      player.accountId,
      player.sessionId,
      now,
    );
  }
}
