import { randomUUID } from 'node:crypto';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { PlayerGameLives } from '../economy/player-game-lives.module.js';
import {
  HEARTBEAT_TIMEOUT_MS,
  resolveAttemptHeartbeat,
} from './attempt-heartbeat.js';
import { finishReservedAttempt } from './attempt-settlement.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';

export class AttemptExpiryService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(AttemptExpiryService.name);
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;

  constructor(
    private readonly runner: TransactionRunner,
    private readonly game: GameplayRepository,
    private readonly lives: PlayerGameLives,
    private readonly enabled: boolean,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  onApplicationBootstrap() {
    if (!this.enabled) return;
    const tick = () => {
      if (this.pending) return;
      this.pending = this.sweep()
        .catch(() => {
          this.logger.error('No se pudo consultar el vencimiento de intentos.');
        })
        .finally(() => {
          this.pending = undefined;
        });
    };
    this.timer = setInterval(tick, 15_000);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    await this.pending;
  }

  async sweep() {
    const cutoff = new Date(this.clock().getTime() - HEARTBEAT_TIMEOUT_MS);
    const candidates = await this.runner.read((tx) =>
      this.game.findExpiredCandidates(tx, cutoff, 50),
    );
    for (const candidate of candidates) {
      try {
        await this.runner.run(
          { tipo: 'SISTEMA', requestId: randomUUID() },
          async (tx) => {
            if (!(await this.game.tryLockAttemptOwner(tx, candidate.jugadorId)))
              return;
            const state = await this.lives.lock(tx, candidate.jugadorId);
            const attempt = await this.game.lockOwnAttempt(
              tx,
              candidate.jugadorId,
              candidate.id,
            );
            if (!attempt) return;
            const now = this.clock();
            const result = resolveAttemptHeartbeat(attempt, now);
            if (result.resolucion !== 'ABANDONADO_POR_TIMEOUT') return;
            if (!state)
              throw new PersistenceInvariantError('Estado de jugador ausente.');
            await finishReservedAttempt(
              tx,
              this.game,
              this.lives,
              state,
              {
                intentoId: attempt.id,
                estado: 'ABANDONADO',
                motivoFinalizacion: 'TIMEOUT',
                finalizadoEn: result.finalizadoEn,
              },
              now,
            );
          },
        );
      } catch {
        this.logger.error(
          'No se pudo liquidar un intento vencido. Se reintentará en el siguiente ciclo.',
        );
      }
    }
  }
}
