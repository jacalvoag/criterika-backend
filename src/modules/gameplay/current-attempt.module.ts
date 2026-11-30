import { Module } from '@nestjs/common';
import {
  APPLICATION_SETTINGS,
  ApplicationConfigModule,
} from '../../config/application-config.module.js';
import type { ApplicationSettings } from '../../config/environment.js';
import { AttemptExpiryService } from './attempt-expiry.service.js';
import { IdempotencyStore } from '../../database/idempotency-store.js';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import {
  REGISTRATION_SETTINGS,
  RegistrationInfrastructureModule,
} from '../../infrastructure/registration/registration-infrastructure.module.js';
import { PlayerAccountAccessModule } from '../accounts/player-account-access.module.js';
import { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import { PlayerAcceptanceAccessModule } from '../legal/player-acceptance-access.module.js';
import { PlayerAcceptanceAccessService } from '../legal/player-acceptance-access.service.js';
import {
  PlayerLockedSession,
  PlayerLockedSessionModule,
} from '../security/player-locked-session.module.js';
import {
  PlayerGameLives,
  PlayerGameLivesModule,
} from '../economy/player-game-lives.module.js';
import { AttemptCommandController } from './attempt-command.controller.js';
import { AttemptCommandService } from './attempt-command.service.js';
import { GameplayRepository } from './repositories/gameplay.repository.js';
import { GameDictionaryRepository } from '../dictionary/repositories/game-dictionary.repository.js';
import { GameCollectionRepository } from '../collection/repositories/game-collection.repository.js';
import { GameEconomyRepository } from '../economy/repositories/game-economy.repository.js';
import { AttemptAnswerController } from './attempt-answer.controller.js';
import { AttemptAnswerService } from './attempt-answer.service.js';
import { AttemptRewardService } from './attempt-reward.service.js';
import { AttemptHistoryController } from './attempt-history.controller.js';
import { AttemptHistoryService } from './attempt-history.service.js';
import { PostgresAttemptHistoryRepository } from './repositories/attempt-history.repository.js';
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
    ApplicationConfigModule,
    PostgresModule,
    PlayerSecurityModule,
    PlayerLearningPathModule,
    PlayerActiveAttemptModule,
    RegistrationInfrastructureModule,
    PlayerAccountAccessModule,
    PlayerAcceptanceAccessModule,
    PlayerLockedSessionModule,
    PlayerGameLivesModule,
  ],
  controllers: [
    CurrentAttemptController,
    AttemptCommandController,
    AttemptAnswerController,
    AttemptHistoryController,
  ],
  providers: [
    GameplayRepository,
    {
      provide: IdempotencyStore,
      inject: [REGISTRATION_SETTINGS],
      useFactory: (settings: RegistrationSettings) =>
        new IdempotencyStore(
          settings.idempotencyHmac,
          settings.idempotencyEncryption,
        ),
    },
    {
      provide: AttemptExpiryService,
      inject: [
        TransactionRunner,
        GameplayRepository,
        PlayerGameLives,
        APPLICATION_SETTINGS,
      ],
      useFactory: (
        runner: TransactionRunner,
        game: GameplayRepository,
        lives: PlayerGameLives,
        settings: ApplicationSettings,
      ) =>
        new AttemptExpiryService(
          runner,
          game,
          lives,
          settings.nodeEnv !== 'test',
        ),
    },
    PostgresAttemptHistoryRepository,
    {
      provide: AttemptHistoryService,
      inject: [
        TransactionRunner,
        PlayerLockedSession,
        GameplayRepository,
        PostgresAttemptHistoryRepository,
        IdempotencyStore,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PlayerLockedSession,
        game: GameplayRepository,
        history: PostgresAttemptHistoryRepository,
        signatures: IdempotencyStore,
      ) =>
        new AttemptHistoryService(runner, sessions, game, history, signatures),
    },
    GameDictionaryRepository,
    GameCollectionRepository,
    GameEconomyRepository,
    {
      provide: AttemptRewardService,
      inject: [
        GameplayRepository,
        GameEconomyRepository,
        GameCollectionRepository,
        GameDictionaryRepository,
      ],
      useFactory: (
        game: GameplayRepository,
        economy: GameEconomyRepository,
        collection: GameCollectionRepository,
        dictionary: GameDictionaryRepository,
      ) => new AttemptRewardService(game, economy, collection, dictionary),
    },
    {
      provide: AttemptAnswerService,
      inject: [
        TransactionRunner,
        PlayerLockedSession,
        PlayerAccountAccessService,
        PlayerGameLives,
        GameplayRepository,
        IdempotencyStore,
        AttemptRewardService,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PlayerLockedSession,
        accounts: PlayerAccountAccessService,
        lives: PlayerGameLives,
        game: GameplayRepository,
        idempotency: IdempotencyStore,
        rewards: AttemptRewardService,
      ) =>
        new AttemptAnswerService({
          runner,
          sessions,
          accounts,
          lives,
          game,
          idempotency,
          rewards,
        }),
    },
    {
      provide: AttemptCommandService,
      inject: [
        TransactionRunner,
        PlayerLockedSession,
        PlayerAccountAccessService,
        PlayerAcceptanceAccessService,
        PlayerGameLives,
        GameplayRepository,
        PlayerLevelPreviewReader,
        IdempotencyStore,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PlayerLockedSession,
        accounts: PlayerAccountAccessService,
        acceptances: PlayerAcceptanceAccessService,
        lives: PlayerGameLives,
        game: GameplayRepository,
        content: PlayerLevelPreviewReader,
        idempotency: IdempotencyStore,
      ) =>
        new AttemptCommandService({
          runner,
          sessions,
          accounts,
          acceptances,
          lives,
          game,
          content,
          idempotency,
        }),
    },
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
