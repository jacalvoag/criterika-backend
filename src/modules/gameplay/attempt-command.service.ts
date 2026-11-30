import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { IdempotencyStore } from '../../database/idempotency-store.js';
import {
  PersistenceInvariantError,
  type JsonValue,
} from '../../database/persistence-values.js';
import type { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import type { PlayerAcceptanceAccessService } from '../legal/player-acceptance-access.service.js';
import type { PlayerGameLives } from '../economy/player-game-lives.module.js';
import type { PlayerLockedSession } from '../security/player-locked-session.module.js';
import {
  playerTransactionContext,
  type VerifiedPlayer,
} from '../security/player-session-verifier.js';
import { buildLearningPath } from '../content/learning-path.js';
import type { GameContentRepository } from '../content/repositories/game-content.repository.js';
import { calculateRewardPolicy } from '../economy/level-reward.js';
import { reserveLife } from '../economy/lives.js';
import { resolveAttemptHeartbeat } from './attempt-heartbeat.js';
import { finishReservedAttempt } from './attempt-settlement.js';
import { newExecutionState } from './playable-execution.js';
import { projectAttempt, readAttemptView } from './attempt-view.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';

export type AttemptCommandError =
  | 'AUTHENTICATION_REQUIRED'
  | 'ACCOUNT_RESTRICTED'
  | 'ACCEPTANCE_REQUIRED'
  | 'LEGAL_CONFIGURATION_MISSING'
  | 'RESOURCE_NOT_FOUND'
  | 'STATE_CONFLICT'
  | 'ACTIVE_ATTEMPT_EXISTS'
  | 'NO_LIVES'
  | 'LEVEL_UNAVAILABLE'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS';

export class AttemptRejected extends Error {
  constructor(readonly code: AttemptCommandError) {
    super(code);
  }
}

type Input = { id: string; key: string; requestId: string };
type Dependencies = {
  runner: Pick<TransactionRunner, 'run'>;
  sessions: PlayerLockedSession;
  accounts: PlayerAccountAccessService;
  acceptances: PlayerAcceptanceAccessService;
  lives: PlayerGameLives;
  game: GameplayRepository;
  content: Pick<
    GameContentRepository,
    'lockLevelForStart' | 'findLearningPath' | 'findPublishedActivities'
  >;
  idempotency: Pick<IdempotencyStore, 'claim' | 'confirm'>;
  clock?: () => Date;
};

export class AttemptCommandService {
  private readonly clock: () => Date;
  constructor(private readonly d: Dependencies) {
    this.clock = d.clock ?? (() => new Date());
  }

  start(player: VerifiedPlayer, input: Input & { zonaHoraria: string }) {
    return this.command(
      player,
      input,
      `/api/v1/levels/${input.id}/attempts`,
      { zonaHoraria: input.zonaHoraria },
      201,
      async (tx) => {
        const { game, content, lives } = this.d;
        let state = await lives.lock(tx, player.accountId);
        const active = await game.lockActiveAttempt(tx, player.accountId);
        await this.authorize(tx, player, 'NEW_ATTEMPT', this.clock());
        const legal = await this.d.acceptances.authorize(
          tx,
          player.accountId,
          'NEW_ATTEMPT',
          { lockCurrentDocuments: true },
        );
        if (!legal.ok) throw new AttemptRejected(legal.reason);
        const level = await content.lockLevelForStart(tx, input.id);
        const now = this.clock();
        await this.authorize(tx, player, 'NEW_ATTEMPT', now);
        if (!state)
          throw new PersistenceInvariantError('Estado de jugador ausente.');
        if (!level) throw new AttemptRejected('RESOURCE_NOT_FOUND');

        const path = buildLearningPath(
          await content.findLearningPath(tx, player.accountId),
        );
        if (!path.ok)
          throw new PersistenceInvariantError('Camino inconsistente.');
        const item = path.items
          .find((unit) => unit.id === level.unidadId)
          ?.niveles.find((entry) => entry.id === level.nivelId);
        if (!item?.disponible) throw new AttemptRejected('LEVEL_UNAVAILABLE');

        if (active) {
          const resolution = resolveAttemptHeartbeat(active, now);
          if (resolution.resolucion !== 'ABANDONADO_POR_TIMEOUT')
            throw new AttemptRejected('ACTIVE_ATTEMPT_EXISTS');
          state = await finishReservedAttempt(
            tx,
            game,
            lives,
            state,
            {
              intentoId: active.id,
              estado: 'ABANDONADO',
              motivoFinalizacion: 'TIMEOUT',
              finalizadoEn: resolution.finalizadoEn,
            },
            now,
          );
        }

        const reserve = reserveLife(
          {
            totales: state.vidasTotales,
            reservadas: 0,
            proximaRegeneracionEn: state.proximaRegeneracionEn,
          },
          now,
        );
        if (!reserve.ok) throw new AttemptRejected('NO_LIVES');
        const policy = calculateRewardPolicy({
          tipo: level.tipo,
          cartaId: level.carta?.id ?? null,
          primeraAprobacionRegistrada: item.completado,
        });
        if (!policy.ok) throw new AttemptRejected('LEVEL_UNAVAILABLE');
        const activities = await content.findPublishedActivities(
          tx,
          level.revisionId,
        );
        const { attempt, actividades, ejecucion } = await game.insertAttempt(
          tx,
          {
            jugadorId: player.accountId,
            nivelId: level.nivelId,
            revisionId: level.revisionId,
            zonaHoraria: input.zonaHoraria,
            iniciadoEn: now,
            gemasPrevistas: policy.recompensa.gemas,
            xpPrevista: policy.recompensa.xp,
            cartaPrevistaId: policy.recompensa.cartaId,
            actividades: activities.map((row) => ({
              actividadId: row.actividadId,
              posicionInicial: row.posicion,
            })),
            terminosIds: level.terminosIds,
            primeraEjecucion: { estadoJuego: newExecutionState() },
          },
        );
        await lives.update(tx, player.accountId, {
          vidasTotales: reserve.state.totales,
          proximaRegeneracionEn: reserve.state.proximaRegeneracionEn,
        });
        return projectAttempt(
          attempt,
          actividades,
          ejecucion.id,
          item.completado,
          null,
        );
      },
    );
  }

  abandon(player: VerifiedPlayer, input: Input) {
    return this.command(
      player,
      input,
      `/api/v1/attempts/${input.id}/abandonments`,
      {},
      200,
      async (tx) => {
        const { game, lives } = this.d;
        const state = await lives.lock(tx, player.accountId);
        const attempt = await game.lockOwnAttempt(
          tx,
          player.accountId,
          input.id,
        );
        const now = this.clock();
        await this.sessionActive(tx, player, now);
        if (!attempt) throw new AttemptRejected('RESOURCE_NOT_FOUND');
        if (attempt.estado !== 'EN_CURSO')
          return readAttemptView(tx, game, attempt);
        if (!state)
          throw new PersistenceInvariantError('Estado de jugador ausente.');
        const expiry = resolveAttemptHeartbeat(attempt, now);
        const finalizadoEn =
          expiry.resolucion === 'ABANDONADO_POR_TIMEOUT'
            ? expiry.finalizadoEn
            : now;
        const motivoFinalizacion =
          expiry.resolucion === 'ABANDONADO_POR_TIMEOUT'
            ? 'TIMEOUT'
            : 'SALIDA_CONFIRMADA';
        await finishReservedAttempt(
          tx,
          game,
          lives,
          state,
          {
            intentoId: attempt.id,
            estado: 'ABANDONADO',
            finalizadoEn,
            motivoFinalizacion,
          },
          now,
        );
        return readAttemptView(tx, game, {
          ...attempt,
          estado: 'ABANDONADO',
          finalizadoEn,
          motivoFinalizacion,
        });
      },
    );
  }

  private async command(
    player: VerifiedPlayer,
    input: Input,
    route: string,
    body: JsonValue,
    status: number,
    execute: (tx: PoolClient) => Promise<ReturnType<typeof projectAttempt>>,
  ) {
    try {
      return await this.d.runner.run(
        playerTransactionContext(player, input.requestId),
        async (tx) => {
          await this.d.sessions.lock(tx, player.accountId, player.sessionId);
          await this.sessionActive(tx, player, this.clock());
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: player.accountId,
              sesionId: player.sessionId,
              metodo: 'POST',
              ruta: route,
              clave: input.key,
            },
            body,
            this.clock(),
            this.clock,
          );
          await this.sessionActive(tx, player, this.clock());
          switch (claim.kind) {
            case 'REPLAY':
              return {
                kind: 'ok',
                view: claim.respuesta,
                replayed: true,
              } as const;
            case 'MISMATCH':
              throw new AttemptRejected('IDEMPOTENCY_KEY_REUSED');
            case 'EXPIRED':
              throw new AttemptRejected('STATE_CONFLICT');
            case 'IN_PROGRESS':
              throw new AttemptRejected('REQUEST_IN_PROGRESS');
            case 'NEW': {
              const view = await execute(tx);
              await this.d.idempotency.confirm(tx, claim.id, status, view);
              return { kind: 'ok', view, replayed: false } as const;
            }
          }
        },
      );
    } catch (error) {
      if (error instanceof AttemptRejected)
        return { kind: 'rejected', code: error.code } as const;
      throw error;
    }
  }

  private async sessionActive(
    tx: PoolClient,
    player: VerifiedPlayer,
    now: Date,
  ) {
    if (
      !(await this.d.sessions.isActive(
        tx,
        player.accountId,
        player.sessionId,
        now,
      ))
    )
      throw new AttemptRejected('AUTHENTICATION_REQUIRED');
  }

  private async authorize(
    tx: PoolClient,
    player: VerifiedPlayer,
    operation: 'NEW_ATTEMPT',
    now: Date,
  ) {
    await this.sessionActive(tx, player, now);
    const access = await this.d.accounts.authorize(
      tx,
      player.accountId,
      operation,
      now,
    );
    if (!access.ok)
      throw new AttemptRejected(
        access.reason === 'ACCOUNT_UNAVAILABLE'
          ? 'AUTHENTICATION_REQUIRED'
          : 'ACCOUNT_RESTRICTED',
      );
  }
}
