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
  PlayerGameLives,
  PlayerGameLivesModule,
} from '../economy/player-game-lives.module.js';
import {
  PlayerLockedSession,
  PlayerLockedSessionModule,
} from '../security/player-locked-session.module.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { AttemptHeartbeatController } from './attempt-heartbeat.controller.js';
import { AttemptHeartbeatService } from './attempt-heartbeat.service.js';
import { GameplayRepository } from './repositories/gameplay.repository.js';

@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    PlayerLockedSessionModule,
    PlayerAccountAccessModule,
    PlayerGameLivesModule,
  ],
  controllers: [AttemptHeartbeatController],
  providers: [
    GameplayRepository,
    PlayerEconomyRateLimitGuard,
    {
      provide: PLAYER_ECONOMY_RATE_LIMITER,
      useClass: PlayerEconomyRateLimiterService,
    },
    {
      provide: AttemptHeartbeatService,
      inject: [
        TransactionRunner,
        PlayerLockedSession,
        PlayerGameLives,
        GameplayRepository,
        PlayerAccountAccessService,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PlayerLockedSession,
        lives: PlayerGameLives,
        attempts: GameplayRepository,
        accounts: PlayerAccountAccessService,
      ) =>
        new AttemptHeartbeatService({
          runner,
          sessions,
          lives,
          attempts,
          accounts,
        }),
    },
  ],
})
export class AttemptHeartbeatModule {}
