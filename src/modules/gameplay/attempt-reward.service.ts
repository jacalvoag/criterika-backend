import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { GameCollectionRepository } from '../collection/repositories/game-collection.repository.js';
import type { GameDictionaryRepository } from '../dictionary/repositories/game-dictionary.repository.js';
import type {
  GameEconomyRepository,
  PlayerStateRow,
} from '../economy/repositories/game-economy.repository.js';
import { calculateStreak } from '../economy/streak.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';
import type { AttemptRow } from './repositories/gameplay.rows.js';

export class AttemptRewardService {
  constructor(
    private readonly game: GameplayRepository,
    private readonly economy: GameEconomyRepository,
    private readonly collection: GameCollectionRepository,
    private readonly dictionary: GameDictionaryRepository,
  ) {}

  async grant(
    tx: PoolClient,
    attempt: AttemptRow,
    state: PlayerStateRow,
    now: Date,
  ) {
    const approval = await this.game.insertFirstApproval(tx, {
      jugadorId: attempt.jugadorId,
      nivelId: attempt.nivelId,
      intentoOrigenId: attempt.id,
      aprobadaEn: now,
      xpOtorgada: attempt.xpPrevista,
      gemasOtorgadas: attempt.gemasPrevistas,
    });
    if (approval) {
      const { aprobacionId } = approval;
      await this.economy.creditLevelReward(tx, {
        cuentaId: attempt.jugadorId,
        aprobacionId,
        gemas: attempt.gemasPrevistas,
        xp: attempt.xpPrevista,
        registradaEn: now,
      });
      if (attempt.cartaPrevistaId)
        await this.collection.grantCard(tx, {
          jugadorId: attempt.jugadorId,
          cartaId: attempt.cartaPrevistaId,
          aprobacionOrigenId: aprobacionId,
          obtenidaEn: now,
        });
      await this.dictionary.grantAttemptTerms(tx, {
        jugadorId: attempt.jugadorId,
        intentoId: attempt.id,
        aprobacionOrigenId: aprobacionId,
        desbloqueadosEn: now,
      });
    }
    const result = calculateStreak({
      racha: {
        dias: state.rachaContadorHito,
        ultimaFechaLocalAprobada: state.rachaUltimoDia,
        zonaHoraria: state.rachaZona,
      },
      aprobadaEn: now,
      zonaHoraria: attempt.zonaHoraria,
    });
    if (!result.ok)
      throw new PersistenceInvariantError('Zona de racha inválida.');
    await this.economy.updateStreak(tx, attempt.jugadorId, result.racha);
  }
}
