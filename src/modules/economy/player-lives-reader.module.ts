import { Module } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { GameEconomyRepository } from './repositories/game-economy.repository.js';

/** Read persisted facts inside the caller's snapshot; this capability never writes. */
export class PlayerLivesReader {
  constructor(private readonly repository: GameEconomyRepository) {}
  find(tx: PoolClient, playerId: string) {
    return this.repository.findPlayerState(tx, playerId);
  }
}

@Module({
  providers: [
    GameEconomyRepository,
    {
      provide: PlayerLivesReader,
      inject: [GameEconomyRepository],
      useFactory: (repository: GameEconomyRepository) =>
        new PlayerLivesReader(repository),
    },
  ],
  exports: [PlayerLivesReader],
})
export class PlayerLivesReaderModule {}
