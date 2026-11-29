import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { calculateLives, settleReservation } from '../economy/lives.js';
import type { PlayerGameLives } from '../economy/player-game-lives.module.js';
import type { PlayerStateRow } from '../economy/repositories/game-economy.repository.js';
import type {
  GameplayRepository,
  FinishAttemptInput,
} from './repositories/gameplay.repository.js';

export async function finishReservedAttempt(
  tx: PoolClient,
  repo: Pick<GameplayRepository, 'finishAttempt'>,
  lives: Pick<PlayerGameLives, 'update'>,
  state: PlayerStateRow,
  finish: FinishAttemptInput,
  now: Date,
) {
  if (state.vidasTotales < 1)
    throw new PersistenceInvariantError('Reserva de vida inconsistente.');
  if (!(await repo.finishAttempt(tx, finish)))
    throw new PersistenceInvariantError(
      'Intento modificado durante el bloqueo.',
    );
  const settlement = settleReservation(
    {
      totales: state.vidasTotales,
      reservadas: 1,
      proximaRegeneracionEn: state.proximaRegeneracionEn,
    },
    finish.estado,
    finish.finalizadoEn,
  );
  if (!settlement.ok)
    throw new PersistenceInvariantError('Reserva de vida inconsistente.');
  const effective = calculateLives(settlement.state, now);
  await lives.update(tx, state.cuentaId, {
    vidasTotales: effective.totales,
    proximaRegeneracionEn: effective.proximaRegeneracionEn,
  });
  return {
    ...state,
    vidasTotales: effective.totales,
    proximaRegeneracionEn: effective.proximaRegeneracionEn,
  };
}
