import { Module } from '@nestjs/common';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { PlayerAccountAccessModule } from '../accounts/player-account-access.module.js';
import { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import { PlayerEconomyRateLimitGuard } from '../economy/player-economy-rate-limit.guard.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from '../economy/player-economy-rate-limiter.js';
import {
  PlayerLivesReader,
  PlayerLivesReaderModule,
} from '../economy/player-lives-reader.module.js';
import {
  PlayerActiveAttemptModule,
  PlayerActiveAttemptReader,
} from '../gameplay/player-active-attempt.module.js';
import { PlayerAcceptanceAccessModule } from '../legal/player-acceptance-access.module.js';
import { PlayerAcceptanceAccessService } from '../legal/player-acceptance-access.service.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import {
  PlayerLearningPathModule,
  PlayerLearningPathReader,
  PlayerLevelPreviewReader,
} from './player-learning-path.module.js';
import { LevelPreviewHttpController } from './level-preview-http.controller.js';
import { LevelPreviewService } from './level-preview.service.js';

@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    PlayerAccountAccessModule,
    PlayerAcceptanceAccessModule,
    PlayerLearningPathModule,
    PlayerLivesReaderModule,
    PlayerActiveAttemptModule,
  ],
  controllers: [LevelPreviewHttpController],
  providers: [
    PostgresSessionManagementRepository,
    PlayerEconomyRateLimitGuard,
    {
      provide: PLAYER_ECONOMY_RATE_LIMITER,
      useClass: PlayerEconomyRateLimiterService,
    },
    {
      provide: LevelPreviewService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        PlayerLearningPathReader,
        PlayerLevelPreviewReader,
        PlayerLivesReader,
        PlayerActiveAttemptReader,
        PlayerAccountAccessService,
        PlayerAcceptanceAccessService,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PostgresSessionManagementRepository,
        path: PlayerLearningPathReader,
        levels: PlayerLevelPreviewReader,
        lives: PlayerLivesReader,
        attempts: PlayerActiveAttemptReader,
        accounts: PlayerAccountAccessService,
        legal: PlayerAcceptanceAccessService,
      ) =>
        new LevelPreviewService({
          runner,
          sessions,
          path,
          levels,
          lives,
          attempts,
          accounts,
          legal,
        }),
    },
  ],
})
export class LevelPreviewModule {}
