import { Module } from '@nestjs/common';
import { IdempotencyStore } from '../../database/idempotency-store.js';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { PlayerAccountAccessModule } from '../accounts/player-account-access.module.js';
import { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import {
  REGISTRATION_SETTINGS,
  RegistrationInfrastructureModule,
} from '../../infrastructure/registration/registration-infrastructure.module.js';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import { RegistrationLegalService } from '../legal/registration-legal.service.js';
import { PostgresLegalAcceptanceRepository } from '../legal/repositories/legal-acceptance.repository.js';
import { PostgresLegalRegistrationRepository } from '../legal/repositories/registration-legal.repository.js';
import { PlayerAcceptanceAccessService } from '../legal/player-acceptance-access.service.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import { PostgresCollectionReadRepository } from '../collection/repositories/collection-read.repository.js';
import { projectReceiptEconomy } from './economy-projection.js';
import { EvolutionShopController } from './evolution-shop.controller.js';
import { EvolutionShopService } from './evolution-shop.service.js';
import { LifeShopController } from './life-shop.controller.js';
import { LifeShopService } from './life-shop.service.js';
import { PlayerEconomyRateLimitGuard } from './player-economy-rate-limit.guard.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from './player-economy-rate-limiter.js';
import { PostgresEconomyReadRepository } from './repositories/economy-read.repository.js';
import { PostgresEvolutionPurchaseRepository } from './repositories/evolution-purchase.repository.js';
import { PostgresLifePurchaseRepository } from './repositories/life-purchase.repository.js';

/**
 * GET /shop/life-packages, POST /me/life-purchases,
 * GET /me/life-purchases/{purchaseId}, POST /collection/cards/{cardId}/evolutions
 * and GET /me/evolution-purchases/{purchaseId}. Kept apart from PlayerEconomyModule
 * because the purchase needs the registration settings (idempotency keys and
 * legal readers), which PlayerEconomyModule composes without.
 */
@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    PlayerAccountAccessModule,
    RegistrationInfrastructureModule,
  ],
  controllers: [LifeShopController, EvolutionShopController],
  providers: [
    PostgresEconomyReadRepository,
    PostgresSessionManagementRepository,
    PlayerEconomyRateLimitGuard,
    // Same composition as the player profile and sessions in
    // RegistrationHttpModule: keys and legal readers come from the registration
    // settings, so overriding that infrastructure keeps working.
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
      provide: PlayerAcceptanceAccessService,
      inject: [PostgresLegalRegistrationRepository, RegistrationLegalService],
      useFactory: (
        documents: PostgresLegalRegistrationRepository,
        legal: RegistrationLegalService,
      ) =>
        new PlayerAcceptanceAccessService(
          documents,
          new PostgresLegalAcceptanceRepository(legal),
        ),
    },
    {
      provide: PLAYER_ECONOMY_RATE_LIMITER,
      useClass: PlayerEconomyRateLimiterService,
    },
    {
      provide: PostgresLifePurchaseRepository,
      useFactory: () =>
        new PostgresLifePurchaseRepository(projectReceiptEconomy),
    },
    {
      provide: LifeShopService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        PlayerAccountAccessService,
        PlayerAcceptanceAccessService,
        IdempotencyStore,
        PostgresLifePurchaseRepository,
        PostgresEconomyReadRepository,
      ],
      useFactory: (
        runner: TransactionRunner,
        management: PostgresSessionManagementRepository,
        accounts: PlayerAccountAccessService,
        acceptances: PlayerAcceptanceAccessService,
        idempotency: IdempotencyStore,
        purchases: PostgresLifePurchaseRepository,
        economy: PostgresEconomyReadRepository,
      ) =>
        new LifeShopService({
          runner,
          management,
          accounts,
          acceptances,
          idempotency,
          purchases,
          economy,
        }),
    },
    PostgresCollectionReadRepository,
    {
      provide: PostgresEvolutionPurchaseRepository,
      useFactory: () =>
        new PostgresEvolutionPurchaseRepository(projectReceiptEconomy),
    },
    {
      provide: EvolutionShopService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        PlayerAccountAccessService,
        PlayerAcceptanceAccessService,
        IdempotencyStore,
        PostgresEvolutionPurchaseRepository,
        PostgresCollectionReadRepository,
      ],
      useFactory: (
        runner: TransactionRunner,
        management: PostgresSessionManagementRepository,
        accounts: PlayerAccountAccessService,
        acceptances: PlayerAcceptanceAccessService,
        idempotency: IdempotencyStore,
        purchases: PostgresEvolutionPurchaseRepository,
        cards: PostgresCollectionReadRepository,
      ) =>
        new EvolutionShopService({
          runner,
          management,
          accounts,
          acceptances,
          idempotency,
          purchases,
          cards,
        }),
    },
  ],
})
export class PlayerShopModule {}
