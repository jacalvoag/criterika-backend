import { Module } from '@nestjs/common';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import {
  PlayerLearningPathModule,
  PlayerLearningPathReader,
} from '../content/player-learning-path.module.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from './player-economy-rate-limiter.js';
import { PlayerEconomyRateLimitGuard } from './player-economy-rate-limit.guard.js';
import { PlayerEconomyController } from './player-economy.controller.js';
import { PlayerEconomyService } from './player-economy.service.js';
import { PostgresEconomyReadRepository } from './repositories/economy-read.repository.js';

/** GET /me/economy, /me/progress and /me/gem-movements. */
@Module({
  imports: [PostgresModule, PlayerSecurityModule, PlayerLearningPathModule],
  controllers: [PlayerEconomyController],
  providers: [
    PostgresEconomyReadRepository,
    PlayerEconomyRateLimitGuard,
    {
      provide: PLAYER_ECONOMY_RATE_LIMITER,
      useClass: PlayerEconomyRateLimiterService,
    },
    {
      provide: PlayerEconomyService,
      inject: [
        TransactionRunner,
        PostgresEconomyReadRepository,
        PlayerLearningPathReader,
      ],
      useFactory: (
        runner: TransactionRunner,
        economy: PostgresEconomyReadRepository,
        path: PlayerLearningPathReader,
      ) => new PlayerEconomyService(runner, economy, path),
    },
  ],
  exports: [PlayerEconomyService],
})
export class PlayerEconomyModule {}
