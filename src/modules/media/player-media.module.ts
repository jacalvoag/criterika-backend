import { Module } from '@nestjs/common';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import { IdempotencyStore } from '../../database/idempotency-store.js';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import {
  REGISTRATION_SETTINGS,
  RegistrationInfrastructureModule,
} from '../../infrastructure/registration/registration-infrastructure.module.js';
import { privacyMediaObjects } from '../../infrastructure/storage/storage-settings.js';
import { PlayerEconomyRateLimitGuard } from '../economy/player-economy-rate-limit.guard.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from '../economy/player-economy-rate-limiter.js';
import { AdminSecurityModule } from '../security/admin-security.module.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { PostgresSessionAccessRepository } from '../security/repositories/session-access.repository.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import { SessionAuthGuard } from '../security/session-auth.guard.js';
import { AdminProtectedMediaService } from './admin-protected-media.service.js';
import { MEDIA_OBJECTS, type MediaObjects } from './media-objects.port.js';
import {
  PlayerAvatarHttpController,
  ProtectedMediaHttpController,
} from './player-media-http.controller.js';
import { PlayerMediaService } from './player-media.service.js';
import { PostgresPlayerMediaRepository } from './repositories/player-media.repository.js';

/**
 * PUT and DELETE /me/avatar and GET /media/{mediaId}. Composed like
 * PlayerShopModule: idempotency keys come from the registration settings.
 * The binaries go to the private privacy bucket and prefix (PRIVACY_S3_*),
 * which the personal export reads and the purge worker cleans.
 */
@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    AdminSecurityModule,
    RegistrationInfrastructureModule,
  ],
  controllers: [PlayerAvatarHttpController, ProtectedMediaHttpController],
  providers: [
    PostgresSessionManagementRepository,
    PostgresPlayerMediaRepository,
    PostgresSessionAccessRepository,
    SessionAuthGuard,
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
      provide: MEDIA_OBJECTS,
      useFactory: () => privacyMediaObjects(process.env),
    },
    {
      provide: AdminProtectedMediaService,
      inject: [
        TransactionRunner,
        PostgresSessionAccessRepository,
        PostgresPlayerMediaRepository,
        MEDIA_OBJECTS,
      ],
      useFactory: (
        runner: TransactionRunner,
        sessions: PostgresSessionAccessRepository,
        media: PostgresPlayerMediaRepository,
        objects: MediaObjects | null,
      ) => new AdminProtectedMediaService({ runner, sessions, media, objects }),
    },
    {
      provide: PlayerMediaService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        IdempotencyStore,
        PostgresPlayerMediaRepository,
        MEDIA_OBJECTS,
      ],
      useFactory: (
        runner: TransactionRunner,
        management: PostgresSessionManagementRepository,
        idempotency: IdempotencyStore,
        media: PostgresPlayerMediaRepository,
        objects: MediaObjects | null,
      ) =>
        new PlayerMediaService({
          runner,
          management,
          idempotency,
          media,
          objects,
        }),
    },
  ],
})
export class PlayerMediaModule {}
