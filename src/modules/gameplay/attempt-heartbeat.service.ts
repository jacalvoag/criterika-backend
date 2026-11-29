import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import { calculateLives, settleReservation } from '../economy/lives.js';
import type { PlayerGameLives } from '../economy/player-game-lives.module.js';
import type { PlayerLockedSession } from '../security/player-locked-session.module.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { playerTransactionContext } from '../security/player-session-verifier.js';
import { resolveAttemptHeartbeat } from './attempt-heartbeat.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';

export interface HeartbeatDependencies {
  runner: {
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  sessions: Pick<PlayerLockedSession, 'lock' | 'isActive'>;
  lives: Pick<PlayerGameLives, 'lock' | 'update'>;
  attempts: Pick<
    GameplayRepository,
    'lockOwnAttempt' | 'touchAttempt' | 'finishAttempt'
  >;
  accounts: Pick<PlayerAccountAccessService, 'authorize'>;
  clock?: () => Date;
}

/** Account, session, state and attempt locks serialize communication and settlement. */
export class AttemptHeartbeatService {
  constructor(private readonly d: HeartbeatDependencies) {}

  execute(player: VerifiedPlayer, attemptId: string, requestId: string) {
    return this.d.runner.run(
      playerTransactionContext(player, requestId),
      async (tx) => {
        await this.d.sessions.lock(tx, player.accountId, player.sessionId);
        const state = await this.d.lives.lock(tx, player.accountId);
        const attempt = await this.d.attempts.lockOwnAttempt(
          tx,
          player.accountId,
          attemptId,
        );
        const now = (this.d.clock ?? (() => new Date()))();
        if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
          throw new PersistenceInvariantError('Reloj inválido.');
        if (
          !(await this.d.sessions.isActive(
            tx,
            player.accountId,
            player.sessionId,
            now,
          ))
        )
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
        if (!attempt)
          return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' } as const;
        if (!state)
          throw new PersistenceInvariantError('Estado de jugador ausente.');
        if (attempt.estado === 'EN_CURSO') {
          const access = await this.d.accounts.authorize(
            tx,
            player.accountId,
            'ONGOING_ATTEMPT',
            now,
          );
          if (!access.ok) {
            if (access.reason === 'ACCOUNT_UNAVAILABLE')
              throw new PersistenceInvariantError('Cuenta ausente.');
            return { kind: 'rejected', code: 'ACCOUNT_RESTRICTED' } as const;
          }
        }
        const resolution = resolveAttemptHeartbeat(attempt, now);
        if (resolution.ok) {
          await this.d.attempts.touchAttempt(
            tx,
            attempt.id,
            resolution.ultimaComunicacionEn,
          );
        } else if (resolution.resolucion === 'ABANDONADO_POR_TIMEOUT') {
          if (state.vidasTotales < 1)
            throw new PersistenceInvariantError(
              'Reserva de vida inconsistente.',
            );
          const finished = await this.d.attempts.finishAttempt(tx, {
            intentoId: attempt.id,
            estado: 'ABANDONADO',
            motivoFinalizacion: 'TIMEOUT',
            finalizadoEn: resolution.finalizadoEn,
          });
          if (!finished)
            throw new PersistenceInvariantError(
              'Intento modificado durante el bloqueo.',
            );
          const settlement = settleReservation(
            {
              totales: state.vidasTotales,
              reservadas: 1,
              proximaRegeneracionEn: state.proximaRegeneracionEn,
            },
            'ABANDONADO',
            resolution.finalizadoEn,
          );
          if (!settlement.ok)
            throw new PersistenceInvariantError(
              'Reserva de vida inconsistente.',
            );
          const effective = calculateLives(settlement.state, now);
          await this.d.lives.update(tx, player.accountId, {
            vidasTotales: effective.totales,
            proximaRegeneracionEn: effective.proximaRegeneracionEn,
          });
        }
        return {
          kind: 'heartbeat',
          heartbeat: {
            intentoId: attempt.id,
            estado: resolution.estado,
            servidorEn: now.toISOString(),
            limiteComunicacionEn: resolution.limiteComunicacionEn.toISOString(),
          },
        } as const;
      },
    );
  }
}
