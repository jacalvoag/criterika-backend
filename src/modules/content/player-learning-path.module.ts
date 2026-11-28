import { Module } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { PathUnitInput } from './learning-path.types.js';
import { GameContentRepository } from './repositories/game-content.repository.js';

interface LearningPathRows {
  findLearningPath(tx: PoolClient, playerId: string): Promise<PathUnitInput[]>;
}

/**
 * Public content capability: the player's whole ordered path inside the
 * caller's transaction. Callers apply buildLearningPath; the repository stays
 * internal to content.
 */
export class PlayerLearningPathReader {
  constructor(private readonly rows: LearningPathRows) {}

  findForPlayer(tx: PoolClient, playerId: string): Promise<PathUnitInput[]> {
    return this.rows.findLearningPath(tx, playerId);
  }
}

@Module({
  providers: [
    GameContentRepository,
    {
      provide: PlayerLearningPathReader,
      inject: [GameContentRepository],
      useFactory: (rows: GameContentRepository) =>
        new PlayerLearningPathReader(rows),
    },
  ],
  exports: [PlayerLearningPathReader],
})
export class PlayerLearningPathModule {}
