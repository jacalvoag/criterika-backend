import { Module } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { GameplayRepository } from './repositories/gameplay.repository.js';

/** Read the owner's active attempt inside the caller's snapshot. */
export class PlayerActiveAttemptReader {
  constructor(private readonly repository: GameplayRepository) {}
  find(tx: PoolClient, playerId: string) {
    return this.repository.findActiveAttempt(tx, playerId);
  }

  activities(tx: PoolClient, attemptId: string) {
    return this.repository.findAttemptActivities(tx, attemptId);
  }

  executionId(tx: PoolClient, attemptId: string) {
    return this.repository.findCurrentExecutionId(tx, attemptId);
  }
}

@Module({
  providers: [
    GameplayRepository,
    {
      provide: PlayerActiveAttemptReader,
      inject: [GameplayRepository],
      useFactory: (repository: GameplayRepository) =>
        new PlayerActiveAttemptReader(repository),
    },
  ],
  exports: [PlayerActiveAttemptReader],
})
export class PlayerActiveAttemptModule {}
