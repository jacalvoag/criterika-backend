import { Module } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { GameEconomyRepository } from './repositories/game-economy.repository.js';

/** The caller supplies the transaction and holds the account lock first. */
export class PlayerGameLives {
  constructor(private readonly repo: GameEconomyRepository) {}
  lock(tx: PoolClient, playerId: string) {
    return this.repo.lockPlayerState(tx, playerId);
  }
  update(
    tx: PoolClient,
    playerId: string,
    lives: { vidasTotales: number; proximaRegeneracionEn: Date | null },
  ) {
    return this.repo.updateLives(tx, playerId, lives);
  }
}

@Module({
  providers: [
    GameEconomyRepository,
    {
      provide: PlayerGameLives,
      inject: [GameEconomyRepository],
      useFactory: (repo: GameEconomyRepository) => new PlayerGameLives(repo),
    },
  ],
  exports: [PlayerGameLives],
})
export class PlayerGameLivesModule {}
