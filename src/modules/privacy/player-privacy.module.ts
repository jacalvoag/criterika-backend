import { Module } from '@nestjs/common';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import { IdempotencyStore } from '../../database/idempotency-store.js';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import {
  REGISTRATION_SETTINGS,
  RegistrationInfrastructureModule,
} from '../../infrastructure/registration/registration-infrastructure.module.js';
import { PlayerEconomyRateLimitGuard } from '../economy/player-economy-rate-limit.guard.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from '../economy/player-economy-rate-limiter.js';
import { PostgresLegalRegistrationRepository } from '../legal/repositories/registration-legal.repository.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import {
  PlayerPrivacyHttpController,
  PrivacyHelpHttpController,
} from './player-privacy-http.controller.js';
import { PlayerPrivacyService } from './player-privacy.service.js';
import { PrivacyHelpService } from './privacy-help.js';
import { PostgresPlayerPrivacyRepository } from './repositories/player-privacy.repository.js';

/**
 * GET /privacy/help, GET and POST /me/privacy/requests,
 * GET /me/privacy/requests/{requestId} and POST .../{requestId}/messages.
 * Composed like PlayerShopModule: idempotency keys, privacy contact and the
 * legal reader come from the registration settings.
 */
@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    RegistrationInfrastructureModule,
  ],
  controllers: [PrivacyHelpHttpController, PlayerPrivacyHttpController],
  providers: [
    PostgresSessionManagementRepository,
    PostgresPlayerPrivacyRepository,
    PlayerEconomyRateLimitGuard,
    {
      provide: PLAYER_ECONOMY_RATE_LIMITER,
      useClass: PlayerEconomyRateLimiterService,
    },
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
      provide: PrivacyHelpService,
      inject: [
        REGISTRATION_SETTINGS,
        TransactionRunner,
        PostgresLegalRegistrationRepository,
      ],
      useFactory: (
        settings: RegistrationSettings,
        runner: TransactionRunner,
        legal: PostgresLegalRegistrationRepository,
      ) => new PrivacyHelpService(settings.privacy, runner, legal),
    },
    {
      provide: PlayerPrivacyService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        IdempotencyStore,
        PostgresPlayerPrivacyRepository,
      ],
      useFactory: (
        runner: TransactionRunner,
        management: PostgresSessionManagementRepository,
        idempotency: IdempotencyStore,
        cases: PostgresPlayerPrivacyRepository,
      ) => new PlayerPrivacyService({ runner, management, idempotency, cases }),
    },
  ],
})
export class PlayerPrivacyModule {}
