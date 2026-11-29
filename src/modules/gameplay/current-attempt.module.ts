import { Module } from '@nestjs/common';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import {
  PlayerLearningPathModule,
  PlayerLevelPreviewReader,
} from '../content/player-learning-path.module.js';
import { PlayerEconomyRateLimitGuard } from '../economy/player-economy-rate-limit.guard.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from '../economy/player-economy-rate-limiter.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import {
  PlayerActiveAttemptModule,
  PlayerActiveAttemptReader,
} from './player-active-attempt.module.js';
import { CurrentAttemptController } from './current-attempt.controller.js';
import { CurrentAttemptService } from './current-attempt.service.js';

@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    PlayerLearningPathModule,
    PlayerActiveAttemptModule,
  ],
  controllers: [CurrentAttemptController],
  providers: [
    PostgresSessionManagementRepository,
    PlayerEconomyRateLimitGuard,
    {
      provide: PLAYER_ECONOMY_RATE_LIMITER,
      useClass: PlayerEconomyRateLimiterService,
    },
    {
      provide: CurrentAttemptService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        PlayerActiveAttemptReader,
        PlayerLevelPreviewReader,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PostgresSessionManagementRepository,
        attempts: PlayerActiveAttemptReader,
        levels: PlayerLevelPreviewReader,
      ) => new CurrentAttemptService({ runner, sessions, attempts, levels }),
    },
  ],
})
export class CurrentAttemptModule {}
