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

/** Published level data remains owned by content and is read in the caller's snapshot. */
export class PlayerLevelPreviewReader {
  constructor(private readonly rows: GameContentRepository) {}

  find(tx: PoolClient, levelId: string) {
    return this.rows.findPublishedLevelPreview(tx, levelId);
  }

  hasFirstApproval(tx: PoolClient, playerId: string, levelId: string) {
    return this.rows.hasFirstApproval(tx, playerId, levelId);
  }
  lockLevelForStart(tx: PoolClient, levelId: string) {
    return this.rows.lockLevelForStart(tx, levelId);
  }
  findLearningPath(tx: PoolClient, playerId: string) {
    return this.rows.findLearningPath(tx, playerId);
  }
  findPublishedActivities(tx: PoolClient, revisionId: string) {
    return this.rows.findPublishedActivities(tx, revisionId);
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
    {
      provide: PlayerLevelPreviewReader,
      inject: [GameContentRepository],
      useFactory: (rows: GameContentRepository) =>
        new PlayerLevelPreviewReader(rows),
    },
  ],
  exports: [PlayerLearningPathReader, PlayerLevelPreviewReader],
})
export class PlayerLearningPathModule {}
