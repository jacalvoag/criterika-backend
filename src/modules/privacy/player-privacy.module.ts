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
import { PublicRegistrationIdempotency } from '../../database/public-registration-idempotency.js';
import { RegistrationUnitOfWork } from '../../infrastructure/registration/registration-unit-of-work.js';
import { SecurityMailProtection } from '../../infrastructure/registration/security-mail-protection.js';
import { privacyMediaObjects } from '../../infrastructure/storage/storage-settings.js';
import {
  MEDIA_OBJECTS,
  type MediaObjects,
} from '../media/media-objects.port.js';
import { PlayerSecurityModule } from '../security/player-security.module.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import { ExternalPrivacyService } from './external-privacy.js';
import {
  PlayerPrivacyHttpController,
  PrivacyHelpHttpController,
} from './player-privacy-http.controller.js';
import { restrictAccountForCancellation } from '../../operations/privacy/privacy-cases.js';
import { PlayerDeletionHttpController } from './player-deletion-http.controller.js';
import { PlayerPersonalExportHttpController } from './player-personal-export-http.controller.js';
import { PlayerPersonalExportService } from './player-personal-export.service.js';
import { PlayerPrivacyService } from './player-privacy.service.js';
import { PrivacyAttachmentService } from './privacy-attachments.js';
import {
  ExternalPrivacyHttpController,
  PrivacyEvidenceGuard,
  PrivacyIntakeGuard,
  PrivacyIntakeHttpController,
} from './privacy-external-http.controller.js';
import { PrivacyHelpService } from './privacy-help.js';
import { PrivacyIntakeService } from './privacy-intake.js';
import { PostgresExternalPrivacyRepository } from './repositories/external-privacy.repository.js';
import { PostgresPlayerPrivacyRepository } from './repositories/player-privacy.repository.js';
import { PostgresPrivacyEvidenceRepository } from './repositories/privacy-evidence.repository.js';
import { PostgresPrivacyIntakeRepository } from './repositories/privacy-intake.repository.js';

/**
 * GET /privacy/help, GET /me/privacy/export, GET and POST /me/privacy/requests,
 * GET /me/privacy/requests/{requestId} and POST .../{requestId}/messages.
 * The external channel (P5): POST /privacy/intake-challenges (+ resend and
 * verify), POST and GET /privacy/requests, GET /privacy/requests/{requestId},
 * and POST .../{requestId}/attachments. The confirmation of a rectified
 * email is composed with the registration controllers.
 * Composed like PlayerShopModule: idempotency keys, mail keys, privacy
 * contact and the legal reader come from the registration settings; the
 * evidence goes to the private media storage (PRIVACY_S3_*).
 */
@Module({
  imports: [
    PostgresModule,
    PlayerSecurityModule,
    RegistrationInfrastructureModule,
  ],
  controllers: [
    PrivacyHelpHttpController,
    PlayerPrivacyHttpController,
    PlayerPersonalExportHttpController,
    PlayerDeletionHttpController,
    PrivacyIntakeHttpController,
    ExternalPrivacyHttpController,
  ],
  providers: [
    PostgresSessionManagementRepository,
    PostgresPlayerPrivacyRepository,
    PostgresPrivacyIntakeRepository,
    PostgresExternalPrivacyRepository,
    PostgresPrivacyEvidenceRepository,
    PlayerEconomyRateLimitGuard,
    PrivacyIntakeGuard,
    PrivacyEvidenceGuard,
    {
      provide: MEDIA_OBJECTS,
      useFactory: () => privacyMediaObjects(process.env),
    },
    {
      provide: PrivacyIntakeService,
      inject: [
        TransactionRunner,
        RegistrationUnitOfWork,
        PublicRegistrationIdempotency,
        SecurityMailProtection,
        PostgresPrivacyIntakeRepository,
      ],
      useFactory: (
        runner: TransactionRunner,
        unitOfWork: RegistrationUnitOfWork,
        idempotency: PublicRegistrationIdempotency,
        protection: SecurityMailProtection,
        intake: PostgresPrivacyIntakeRepository,
      ) =>
        new PrivacyIntakeService({
          runner,
          unitOfWork,
          idempotency,
          protection,
          intake,
        }),
    },
    {
      provide: ExternalPrivacyService,
      inject: [
        TransactionRunner,
        RegistrationUnitOfWork,
        PublicRegistrationIdempotency,
        PrivacyIntakeService,
        PostgresExternalPrivacyRepository,
      ],
      useFactory: (
        runner: TransactionRunner,
        unitOfWork: RegistrationUnitOfWork,
        idempotency: PublicRegistrationIdempotency,
        intake: PrivacyIntakeService,
        cases: PostgresExternalPrivacyRepository,
      ) =>
        new ExternalPrivacyService({
          runner,
          unitOfWork,
          idempotency,
          intake,
          cases,
        }),
    },
    {
      provide: PrivacyAttachmentService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        IdempotencyStore,
        RegistrationUnitOfWork,
        PublicRegistrationIdempotency,
        PrivacyIntakeService,
        PostgresPrivacyEvidenceRepository,
        MEDIA_OBJECTS,
      ],
      useFactory: (
        runner: TransactionRunner,
        management: PostgresSessionManagementRepository,
        idempotency: IdempotencyStore,
        unitOfWork: RegistrationUnitOfWork,
        publicIdempotency: PublicRegistrationIdempotency,
        intake: PrivacyIntakeService,
        evidence: PostgresPrivacyEvidenceRepository,
        objects: MediaObjects | null,
      ) =>
        new PrivacyAttachmentService({
          runner,
          management,
          idempotency,
          unitOfWork,
          publicIdempotency,
          intake,
          evidence,
          objects,
        }),
    },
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
      provide: PlayerPersonalExportService,
      inject: [
        TransactionRunner,
        PostgresSessionManagementRepository,
        MEDIA_OBJECTS,
      ],
      useFactory: (
        runner: TransactionRunner,
        management: PostgresSessionManagementRepository,
        objects: MediaObjects | null,
      ) => new PlayerPersonalExportService({ runner, management, objects }),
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
      ) =>
        new PlayerPrivacyService({
          runner,
          management,
          idempotency,
          cases,
          restrictForCancellation: restrictAccountForCancellation,
        }),
    },
  ],
})
export class PlayerPrivacyModule {}
