import { PostgresAdminLegalAcceptanceRepository } from '../accounts/repositories/admin-legal-acceptance.repository.js';
import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import { PublicRegistrationIdempotency } from '../../database/public-registration-idempotency.js';
import { RegistrationPasswords } from '../../infrastructure/registration/registration-crypto.js';
import { RegistrationInfrastructureModule } from '../../infrastructure/registration/registration-infrastructure.module.js';
import { RegistrationLegalReader } from '../../infrastructure/registration/registration-legal-reader.js';
import { RegistrationUnitOfWork } from '../../infrastructure/registration/registration-unit-of-work.js';
import { RegistrationApplication } from './registration-application.js';
import { RegistrationCommands } from './registration-commands.js';
import { RegistrationHttpController } from './registration-http.controller.js';
import { PostgresLoginAccountRepository } from '../accounts/repositories/login-account.repository.js';
import { PostgresPlayerAccountStateRepository } from '../accounts/repositories/player-account-state.repository.js';
import { PostgresPlayerProfileRepository } from '../accounts/repositories/player-profile.repository.js';
import { PostgresLegalRegistrationRepository } from '../legal/repositories/registration-legal.repository.js';
import { PostgresLegalAcceptanceRepository } from '../legal/repositories/legal-acceptance.repository.js';
import { RegistrationLegalService } from '../legal/registration-legal.service.js';
import { PlayerAcceptanceAccessService } from '../legal/player-acceptance-access.service.js';
import { RegistrationPlayerSessionsService } from '../security/registration-player-sessions.service.js';
import { PostgresSessionAccessRepository } from '../security/repositories/session-access.repository.js';
import { PlayerRefreshApplication } from './player-refresh-application.js';
import { PlayerRefreshService } from './player-refresh.js';
import { PlayerSessionView } from './player-session-view.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import { REGISTRATION_SETTINGS } from '../../infrastructure/registration/registration-infrastructure.module.js';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import { PlayerAuthGuard } from '../security/player-auth.guard.js';
import {
  PLAYER_ACCESS_TOKEN_KEY,
  PlayerSessionVerifier,
} from '../security/player-session-verifier.js';
import type { PlayerAccessTokenKey } from '../security/player-access-token.js';
import { PlayerLogoutHttpController } from './player-logout-http.controller.js';
import { PlayerSessionManagement } from './player-session-management.js';
import { PlayerSessionsHttpController } from './player-sessions-http.controller.js';
import { PlayerProfileHttpController } from '../accounts/player-profile-http.controller.js';
import { PlayerProfileService } from '../accounts/player-profile.service.js';
import { PlayerAcceptancesHttpController } from '../legal/player-acceptances-http.controller.js';
import { PlayerAcceptancesService } from '../legal/player-acceptances.js';
import { RegistrationRateLimitGuard } from './registration-rate-limit.guard.js';
import { MaintenanceHttpController } from '../system/maintenance-http.controller.js';
import { MaintenanceQueryService } from '../system/maintenance-query.service.js';
import { PostgresMaintenanceReadRepository } from '../system/repositories/maintenance-read.repository.js';
import { LearningPathHttpController } from '../content/learning-path-http.controller.js';
import { LearningPathCursorProtection } from '../content/learning-path-cursor.js';
import { LearningPathQueryService } from '../content/learning-path-query.service.js';
import {
  PlayerLearningPathModule,
  PlayerLearningPathReader,
} from '../content/player-learning-path.module.js';
import { DictionaryHttpController } from '../dictionary/dictionary-http.controller.js';
import { DictionaryCursorProtection } from '../dictionary/dictionary-cursor.js';
import { DictionaryQueryService } from '../dictionary/dictionary-query.service.js';
import { PostgresDictionaryReadRepository } from '../dictionary/repositories/dictionary-read.repository.js';
import { CollectionHttpController } from '../collection/collection-http.controller.js';
import { CollectionCursorProtection } from '../collection/collection-cursor.js';
import { CollectionQueryService } from '../collection/collection-query.service.js';
import { PostgresCollectionReadRepository } from '../collection/repositories/collection-read.repository.js';
import { AdminLegalHttpController } from '../legal/admin-legal-http.controller.js';
import { AdminLegalCursorProtection } from '../legal/admin-legal-cursor.js';
import { AdminLegalQueryService } from '../legal/admin-legal-query.service.js';
import { AdminLegalDraftHttpController } from '../legal/admin-legal-draft-http.controller.js';
import { AdminLegalPublicationHttpController } from '../legal/admin-legal-publication-http.controller.js';
import { AdminLegalPublicationService } from '../legal/admin-legal-publication.service.js';
import { PostgresLegalPublicationRepository } from '../legal/repositories/legal-publication.repository.js';
import { AdminLegalDraftService } from '../legal/admin-legal-draft.service.js';
import { PostgresLegalDraftRepository } from '../legal/repositories/legal-draft.repository.js';
import { PostgresAdminLegalReadRepository } from '../legal/repositories/admin-legal-read.repository.js';
import { AdminOverviewHttpController } from '../admin/admin-overview-http.controller.js';
import { AdminOverviewService } from '../admin/admin-overview.service.js';
import { PostgresAdminOverviewRepository } from '../admin/repositories/admin-overview.repository.js';
import { AdminSnapshotReader } from '../security/admin-snapshot-reader.js';
import { AdminWriteExecutor } from '../security/admin-write-executor.js';
import { AdminPageCursor } from '../security/admin-page-cursor.js';
import { AdminUnitHttpController } from '../content/admin-unit-http.controller.js';
import { AdminPlayerHttpController } from '../accounts/admin-player-http.controller.js';
import { AdminPlayerService } from '../accounts/admin-player.service.js';
import { AdminModerationHttpController } from '../moderation/admin-moderation-http.controller.js';
import { AdminMediaHttpController } from '../media/admin-media-http.controller.js';
import {
  AdminMediaService,
  MEDIA_OBJECT_STORAGE,
} from '../media/admin-media.service.js';
import { MediaImageProcessor } from '../media/media-image-processor.js';
import { PostgresAdminMediaRepository } from '../media/repositories/admin-media.repository.js';
import type { WritableObjectStorage } from '../system/object-storage.port.js';
import { AdminPrivacyHttpController } from '../privacy/admin-privacy-http.controller.js';
import { EmailConfirmationApplication } from '../privacy/email-confirmation-application.js';
import { EmailConfirmationHttpController } from '../privacy/email-confirmation-http.controller.js';
import { EmailRectification } from '../privacy/email-rectification.js';
import { PrivacyNotices } from '../privacy/privacy-notices.js';
import { AdminPrivacyService } from '../privacy/admin-privacy.service.js';
import { PostgresAdminPrivacyRepository } from '../privacy/repositories/admin-privacy.repository.js';
import { privateDocumentReader } from '../privacy/private-document-reader.js';
import { privacyStorage } from '../../infrastructure/storage/storage-settings.js';
import { AdminModerationService } from '../moderation/admin-moderation.service.js';
import { PostgresAdminModerationRepository } from '../moderation/repositories/admin-moderation.repository.js';
import { PlayerGameLives } from '../economy/player-game-lives.module.js';
import { classifyPlayerState } from '../accounts/admin-player-state.js';
import { PostgresAdminPlayerRepository } from '../accounts/repositories/admin-player.repository.js';
import { PostgresAdminPlayerWriteRepository } from '../accounts/repositories/admin-player-write.repository.js';
import { PostgresEconomyReadRepository } from '../economy/repositories/economy-read.repository.js';
import { GameEconomyRepository } from '../economy/repositories/game-economy.repository.js';
import { GameCollectionRepository } from '../collection/repositories/game-collection.repository.js';
import { GameDictionaryRepository } from '../dictionary/repositories/game-dictionary.repository.js';
import { GameplayRepository } from '../gameplay/repositories/gameplay.repository.js';
import { AdminCardHttpController } from '../content/admin-card-http.controller.js';
import { AdminCardService } from '../content/admin-card.service.js';
import { PostgresAdminCardRepository } from '../content/repositories/admin-card.repository.js';
import { AdminActivityHttpController } from '../content/admin-activity-http.controller.js';
import { AdminActivityService } from '../content/admin-activity.service.js';
import { AdminLevelHttpController } from '../content/admin-level-http.controller.js';
import { AdminLevelService } from '../content/admin-level.service.js';
import { PostgresAdminActivityRepository } from '../content/repositories/admin-activity.repository.js';
import { PostgresAdminLevelRepository } from '../content/repositories/admin-level.repository.js';
import { AdminUnitService } from '../content/admin-unit.service.js';
import { PostgresAdminUnitRepository } from '../content/repositories/admin-unit.repository.js';
import { AdminTermHttpController } from '../dictionary/admin-term-http.controller.js';
import { AdminTermService } from '../dictionary/admin-term.service.js';
import { PostgresAdminTermReadRepository } from '../dictionary/repositories/admin-term-read.repository.js';
import { PostgresAdminTermWriteRepository } from '../dictionary/repositories/admin-term-write.repository.js';
import { AuditHttpController } from '../audit/audit-http.controller.js';
import { AuditCursorProtection } from '../audit/audit-cursor.js';
import { AuditQueryService } from '../audit/audit-query.service.js';
import { PostgresAuditReadRepository } from '../audit/repositories/audit-read.repository.js';
import { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import { IdempotencyStore } from '../../database/idempotency-store.js';
import { PlayerLogoutService } from './player-logout.js';
import { PlayerLoginApplication } from './player-login-application.js';
import { PlayerLoginHttpController } from './player-login-http.controller.js';
import { PlayerLoginService } from './player-login.js';
import { CredentialAttemptLimiter } from './credential-attempt-limiter.js';
import { PostgresPasswordRepository } from './repositories/password.repository.js';
import { PlayerPasswordChangeService } from './player-password-change.js';
import { PlayerPasswordHttpController } from './player-password-http.controller.js';
import { PasswordRecoveryApplication } from './password-recovery-application.js';
import { PasswordRecoveryHttpController } from './password-recovery-http.controller.js';
import { PasswordRecoveryService } from './password-recovery.js';
import { SecurityMailProtection } from '../../infrastructure/registration/security-mail-protection.js';
import { AdminLoginApplication } from './admin-login-application.js';
import { AdminLoginHttpController } from './admin-login-http.controller.js';
import { AdminRefreshApplication } from './admin-session-refresh-application.js';
import { AdminSessionRefresh } from './admin-session-refresh.js';
import {
  ADMIN_PANEL_ORIGINS,
  AdminSessionHttpController,
} from './admin-session-http.controller.js';
import {
  ADMIN_ACCESS_TOKEN_KEY,
  AdminSessionVerifier,
} from '../security/admin-session-verifier.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../security/admin-auth.guard.js';
import { SessionAuthGuard } from '../security/session-auth.guard.js';
import { AdminLoginService } from './admin-login.js';
import { PostgresAdminChallengeRepository } from './repositories/admin-challenge.repository.js';
import { PostgresAdminIdentityRepository } from '../accounts/repositories/admin-identity.repository.js';
import { AdminSessionsService } from '../security/admin-sessions.service.js';
import { PostgresPlayerSessionRepository } from '../security/repositories/registration-session.repository.js';
import { PlayerReauthenticationHttpController } from './player-reauthentication-http.controller.js';
import { SessionReauthentication } from './session-reauthentication.js';
import { PostgresSessionIdentityRepository } from '../security/repositories/session-identity.repository.js';

@Module({})
export class RegistrationHttpModule {
  /**
   * The provided provider must expose REGISTRATION_RATE_LIMITER. This explicit
   * dependency prevents enabling public routes without a configured limiter.
   * The limiter must match the deployment topology.
   */
  static register(limiter: Provider): DynamicModule {
    return {
      module: RegistrationHttpModule,
      imports: [RegistrationInfrastructureModule, PlayerLearningPathModule],
      controllers: [
        RegistrationHttpController,
        PlayerLoginHttpController,
        PlayerLogoutHttpController,
        PlayerSessionsHttpController,
        PlayerProfileHttpController,
        PlayerAcceptancesHttpController,
        AuditHttpController,
        AdminOverviewHttpController,
        AdminTermHttpController,
        AdminUnitHttpController,
        AdminLevelHttpController,
        AdminActivityHttpController,
        AdminCardHttpController,
        AdminPlayerHttpController,
        AdminModerationHttpController,
        AdminMediaHttpController,
        AdminPrivacyHttpController,
        AdminLegalHttpController,
        AdminLegalDraftHttpController,
        AdminLegalPublicationHttpController,
        MaintenanceHttpController,
        DictionaryHttpController,
        CollectionHttpController,
        LearningPathHttpController,
        PlayerReauthenticationHttpController,
        PlayerPasswordHttpController,
        PasswordRecoveryHttpController,
        EmailConfirmationHttpController,
        AdminLoginHttpController,
        AdminSessionHttpController,
      ],
      providers: [
        limiter,
        PostgresLoginAccountRepository,
        PostgresSessionAccessRepository,
        PostgresSessionManagementRepository,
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
          provide: PlayerSessionManagement,
          inject: [
            TransactionRunner,
            PostgresSessionManagementRepository,
            PostgresSessionAccessRepository,
            IdempotencyStore,
          ],
          useFactory: (
            runner: TransactionRunner,
            management: PostgresSessionManagementRepository,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
          ) =>
            new PlayerSessionManagement({
              runner,
              management,
              sessions,
              idempotency,
            }),
        },
        PostgresPlayerProfileRepository,
        PostgresPlayerAccountStateRepository,
        {
          provide: PlayerProfileService,
          inject: [
            TransactionRunner,
            PostgresPlayerProfileRepository,
            PostgresPlayerAccountStateRepository,
            PostgresSessionManagementRepository,
            IdempotencyStore,
          ],
          useFactory: (
            runner: TransactionRunner,
            profiles: PostgresPlayerProfileRepository,
            states: PostgresPlayerAccountStateRepository,
            management: PostgresSessionManagementRepository,
            idempotency: IdempotencyStore,
          ) =>
            new PlayerProfileService({
              runner,
              profiles,
              states,
              management,
              idempotency,
            }),
        },
        RegistrationRateLimitGuard,
        PostgresAuditReadRepository,
        PostgresAdminLegalReadRepository,
        {
          provide: AdminLegalCursorProtection,
          inject: [REGISTRATION_SETTINGS],
          useFactory: (settings: RegistrationSettings) =>
            new AdminLegalCursorProtection(settings.idempotencyHmac),
        },
        {
          provide: AdminLegalQueryService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            PostgresAdminLegalReadRepository,
            AdminLegalCursorProtection,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            legal: PostgresAdminLegalReadRepository,
            cursors: AdminLegalCursorProtection,
          ) => new AdminLegalQueryService({ runner, sessions, legal, cursors }),
        },
        PostgresLegalDraftRepository,
        {
          provide: AdminLegalDraftService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            PostgresLegalDraftRepository,
            IdempotencyStore,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            drafts: PostgresLegalDraftRepository,
            idempotency: IdempotencyStore,
          ) =>
            new AdminLegalDraftService({
              runner,
              sessions,
              drafts,
              idempotency,
            }),
        },
        {
          provide: AdminLegalPublicationService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminPlayerWriteRepository,
            REGISTRATION_SETTINGS,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            writes: PostgresAdminPlayerWriteRepository,
            settings: RegistrationSettings,
          ) =>
            new AdminLegalPublicationService({
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              publication: new PostgresLegalPublicationRepository(
                settings.privacy,
              ),
              identity: writes,
            }),
        },
        PostgresMaintenanceReadRepository,
        PostgresDictionaryReadRepository,
        PostgresCollectionReadRepository,
        {
          provide: CollectionCursorProtection,
          inject: [REGISTRATION_SETTINGS],
          useFactory: (settings: RegistrationSettings) =>
            new CollectionCursorProtection(settings.idempotencyHmac),
        },
        {
          provide: CollectionQueryService,
          inject: [
            TransactionRunner,
            PostgresSessionManagementRepository,
            PostgresCollectionReadRepository,
            CollectionCursorProtection,
          ],
          useFactory: (
            runner: TransactionRunner,
            management: PostgresSessionManagementRepository,
            collection: PostgresCollectionReadRepository,
            cursors: CollectionCursorProtection,
          ) =>
            new CollectionQueryService({
              runner,
              management,
              collection,
              cursors,
            }),
        },
        {
          provide: DictionaryCursorProtection,
          inject: [REGISTRATION_SETTINGS],
          useFactory: (settings: RegistrationSettings) =>
            new DictionaryCursorProtection(settings.idempotencyHmac),
        },
        {
          provide: DictionaryQueryService,
          inject: [
            TransactionRunner,
            PostgresSessionManagementRepository,
            PostgresDictionaryReadRepository,
            DictionaryCursorProtection,
          ],
          useFactory: (
            runner: TransactionRunner,
            management: PostgresSessionManagementRepository,
            dictionary: PostgresDictionaryReadRepository,
            cursors: DictionaryCursorProtection,
          ) =>
            new DictionaryQueryService({
              runner,
              management,
              dictionary,
              cursors,
            }),
        },
        {
          provide: LearningPathCursorProtection,
          inject: [REGISTRATION_SETTINGS],
          useFactory: (settings: RegistrationSettings) =>
            new LearningPathCursorProtection(settings.idempotencyHmac),
        },
        {
          provide: LearningPathQueryService,
          inject: [
            TransactionRunner,
            PostgresSessionManagementRepository,
            PlayerLearningPathReader,
            LearningPathCursorProtection,
          ],
          useFactory: (
            runner: TransactionRunner,
            management: PostgresSessionManagementRepository,
            path: PlayerLearningPathReader,
            cursors: LearningPathCursorProtection,
          ) =>
            new LearningPathQueryService({
              runner,
              management,
              path,
              cursors,
            }),
        },
        {
          provide: MaintenanceQueryService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            PostgresMaintenanceReadRepository,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            maintenance: PostgresMaintenanceReadRepository,
          ) => new MaintenanceQueryService({ runner, sessions, maintenance }),
        },
        PostgresAdminUnitRepository,
        PostgresAdminLevelRepository,
        PostgresAdminActivityRepository,
        PostgresAdminPlayerWriteRepository,
        PostgresEconomyReadRepository,
        {
          provide: PostgresAdminPlayerRepository,
          useFactory: () =>
            new PostgresAdminPlayerRepository(classifyPlayerState),
        },
        {
          provide: AdminPlayerService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminPlayerRepository,
            PostgresAdminPlayerWriteRepository,
            PostgresEconomyReadRepository,
            PlayerLearningPathReader,
            PostgresPlayerProfileRepository,
            PostgresPlayerAccountStateRepository,
            REGISTRATION_SETTINGS,
            RegistrationLegalService,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            players: PostgresAdminPlayerRepository,
            writes: PostgresAdminPlayerWriteRepository,
            economy: PostgresEconomyReadRepository,
            path: PlayerLearningPathReader,
            profiles: PostgresPlayerProfileRepository,
            states: PostgresPlayerAccountStateRepository,
            settings: RegistrationSettings,
            legal: RegistrationLegalService,
          ) => {
            const rewards = new GameEconomyRepository();
            const game = new GameplayRepository();
            const cards = new GameCollectionRepository();
            const terms = new GameDictionaryRepository();
            return new AdminPlayerService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              acceptances: new PostgresAdminLegalAcceptanceRepository(
                new PostgresLegalAcceptanceRepository(legal),
              ),
              acceptanceCursors: new AdminPageCursor(
                settings.idempotencyHmac,
                'player-legal-acceptances',
              ),
              players,
              writes,
              economy,
              path,
              profiles,
              states,
              restorer: {
                insertFirstApproval: (tx, input) =>
                  game.insertFirstApproval(tx, input),
                creditLevelReward: (tx, input) =>
                  rewards.creditLevelReward(tx, input),
                grantCard: (tx, input) => cards.grantCard(tx, input),
                grantAttemptTerms: (tx, input) =>
                  terms.grantAttemptTerms(tx, input),
              },
              cursors: new AdminPageCursor(settings.idempotencyHmac, 'players'),
              movementCursors: new AdminPageCursor(
                settings.idempotencyHmac,
                'player-gems',
              ),
            });
          },
        },
        PostgresAdminModerationRepository,
        {
          provide: AdminModerationService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminModerationRepository,
            PostgresAdminPlayerWriteRepository,
            REGISTRATION_SETTINGS,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            moderation: PostgresAdminModerationRepository,
            writes: PostgresAdminPlayerWriteRepository,
            settings: RegistrationSettings,
          ) =>
            new AdminModerationService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              moderation,
              writes,
              game: new GameplayRepository(),
              lives: new PlayerGameLives(new GameEconomyRepository()),
              sanctionCursors: new AdminPageCursor(
                settings.idempotencyHmac,
                'sanctions',
              ),
              caseCursors: new AdminPageCursor(
                settings.idempotencyHmac,
                'review-cases',
              ),
            }),
        },
        PostgresAdminPrivacyRepository,
        {
          provide: AdminPrivacyService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminPrivacyRepository,
            PostgresAdminPlayerWriteRepository,
            REGISTRATION_SETTINGS,
            SecurityMailProtection,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            privacy: PostgresAdminPrivacyRepository,
            writes: PostgresAdminPlayerWriteRepository,
            settings: RegistrationSettings,
            protection: SecurityMailProtection,
          ) =>
            new AdminPrivacyService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              runner,
              privacy,
              identity: writes,
              objects: privateDocumentReader(process.env),
              emails: new EmailRectification(protection),
              notices: new PrivacyNotices(protection),
              requestCursors: new AdminPageCursor(
                settings.idempotencyHmac,
                'privacy-requests',
              ),
            }),
        },
        PostgresAdminMediaRepository,
        {
          provide: MEDIA_OBJECT_STORAGE,
          useFactory: () => privacyStorage(process.env) ?? null,
        },
        {
          provide: AdminMediaService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminMediaRepository,
            MEDIA_OBJECT_STORAGE,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            media: PostgresAdminMediaRepository,
            storage: WritableObjectStorage | null,
          ) =>
            new AdminMediaService({
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              runner,
              sessions,
              media,
              processor: new MediaImageProcessor(),
              storage: storage ?? undefined,
            }),
        },
        PostgresAdminCardRepository,
        {
          provide: AdminCardService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminCardRepository,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            cards: PostgresAdminCardRepository,
          ) =>
            new AdminCardService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              cards,
            }),
        },
        {
          provide: AdminLevelService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminLevelRepository,
            PostgresAdminActivityRepository,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            levels: PostgresAdminLevelRepository,
            activities: PostgresAdminActivityRepository,
          ) =>
            new AdminLevelService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              levels,
              activities,
            }),
        },
        {
          provide: AdminActivityService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminActivityRepository,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            activities: PostgresAdminActivityRepository,
          ) =>
            new AdminActivityService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              activities,
            }),
        },
        {
          provide: AdminUnitService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminUnitRepository,
            REGISTRATION_SETTINGS,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            units: PostgresAdminUnitRepository,
            settings: RegistrationSettings,
          ) =>
            new AdminUnitService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              units,
              cursors: new AdminPageCursor(settings.idempotencyHmac, 'units'),
            }),
        },
        PostgresAdminTermReadRepository,
        PostgresAdminTermWriteRepository,
        {
          provide: AdminTermService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            IdempotencyStore,
            PostgresAdminTermReadRepository,
            PostgresAdminTermWriteRepository,
            REGISTRATION_SETTINGS,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            idempotency: IdempotencyStore,
            reads: PostgresAdminTermReadRepository,
            writes: PostgresAdminTermWriteRepository,
            settings: RegistrationSettings,
          ) =>
            new AdminTermService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              executor: new AdminWriteExecutor({
                runner,
                sessions,
                idempotency,
              }),
              reads,
              writes,
              cursors: new AdminPageCursor(settings.idempotencyHmac, 'terms'),
            }),
        },
        PostgresAdminOverviewRepository,
        {
          provide: AdminOverviewService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            PostgresAdminOverviewRepository,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            overview: PostgresAdminOverviewRepository,
          ) =>
            new AdminOverviewService({
              reader: new AdminSnapshotReader({ runner, sessions }),
              overview,
            }),
        },
        {
          provide: AuditCursorProtection,
          inject: [REGISTRATION_SETTINGS],
          useFactory: (settings: RegistrationSettings) =>
            new AuditCursorProtection(settings.idempotencyHmac),
        },
        {
          provide: AuditQueryService,
          inject: [
            TransactionRunner,
            PostgresSessionAccessRepository,
            PostgresAuditReadRepository,
            AuditCursorProtection,
          ],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
            audit: PostgresAuditReadRepository,
            cursors: AuditCursorProtection,
          ) => new AuditQueryService({ runner, sessions, audit, cursors }),
        },
        {
          provide: PlayerAcceptancesService,
          inject: [
            TransactionRunner,
            RegistrationLegalService,
            PostgresSessionManagementRepository,
            IdempotencyStore,
          ],
          useFactory: (
            runner: TransactionRunner,
            legal: RegistrationLegalService,
            management: PostgresSessionManagementRepository,
            idempotency: IdempotencyStore,
          ) =>
            new PlayerAcceptancesService({
              runner,
              acceptances: new PostgresLegalAcceptanceRepository(legal),
              management,
              idempotency,
            }),
        },
        {
          provide: PlayerAcceptanceAccessService,
          inject: [
            PostgresLegalRegistrationRepository,
            RegistrationLegalService,
          ],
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
          provide: PlayerLoginService,
          inject: [
            PostgresLoginAccountRepository,
            RegistrationPasswords,
            PostgresPlayerProfileRepository,
            PostgresPlayerAccountStateRepository,
            PlayerAcceptanceAccessService,
            RegistrationPlayerSessionsService,
          ],
          useFactory: (
            accounts: PostgresLoginAccountRepository,
            passwords: RegistrationPasswords,
            profiles: PostgresPlayerProfileRepository,
            states: PostgresPlayerAccountStateRepository,
            acceptances: PlayerAcceptanceAccessService,
            sessions: RegistrationPlayerSessionsService,
          ) =>
            new PlayerLoginService({
              accounts,
              passwords,
              profiles,
              states,
              acceptances,
              sessions,
            }),
        },
        {
          // The verifier uses the same key material as the session signer.
          provide: PLAYER_ACCESS_TOKEN_KEY,
          inject: [RegistrationJwtSigner, REGISTRATION_SETTINGS],
          useFactory: (
            signer: RegistrationJwtSigner,
            settings: RegistrationSettings,
          ): PlayerAccessTokenKey => ({
            publicKey: signer.publicKey,
            issuer: settings.jwtIssuer,
            audience: settings.jwtAudience,
            keyId: settings.jwtKeyId,
          }),
        },
        {
          provide: PlayerSessionVerifier,
          inject: [
            PLAYER_ACCESS_TOKEN_KEY,
            TransactionRunner,
            PostgresSessionAccessRepository,
          ],
          useFactory: (
            key: PlayerAccessTokenKey,
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
          ) => new PlayerSessionVerifier(key, runner, sessions),
        },
        PlayerAuthGuard,
        {
          provide: ADMIN_ACCESS_TOKEN_KEY,
          inject: [RegistrationJwtSigner, REGISTRATION_SETTINGS],
          useFactory: (
            signer: RegistrationJwtSigner,
            settings: RegistrationSettings,
          ): PlayerAccessTokenKey => ({
            publicKey: signer.publicKey,
            issuer: settings.jwtIssuer,
            audience: settings.jwtAdminAudience,
            keyId: settings.jwtKeyId,
          }),
        },
        {
          provide: AdminSessionVerifier,
          inject: [
            ADMIN_ACCESS_TOKEN_KEY,
            TransactionRunner,
            PostgresSessionAccessRepository,
          ],
          useFactory: (
            key: PlayerAccessTokenKey,
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
          ) => new AdminSessionVerifier(key, runner, sessions),
        },
        AdminAuthGuard,
        AdminPermissionGuard,
        SessionAuthGuard,
        {
          provide: ADMIN_PANEL_ORIGINS,
          inject: [REGISTRATION_SETTINGS],
          useFactory: (settings: RegistrationSettings) =>
            settings.adminPanelOrigins,
        },
        {
          provide: AdminSessionRefresh,
          inject: [
            PostgresSessionAccessRepository,
            PostgresAdminIdentityRepository,
            AdminSessionsService,
            TransactionRunner,
          ],
          useFactory: (
            sessions: PostgresSessionAccessRepository,
            identities: PostgresAdminIdentityRepository,
            access: AdminSessionsService,
            runner: TransactionRunner,
          ) =>
            new AdminSessionRefresh({ sessions, identities, access, runner }),
        },
        {
          provide: AdminRefreshApplication,
          inject: [
            AdminSessionRefresh,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
          ],
          useFactory: (
            refresh: AdminSessionRefresh,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
          ) =>
            new AdminRefreshApplication({ refresh, idempotency, unitOfWork }),
        },
        PostgresSessionIdentityRepository,
        PostgresPasswordRepository,
        PostgresAdminChallengeRepository,
        PostgresAdminIdentityRepository,
        PostgresPlayerSessionRepository,
        {
          provide: AdminSessionsService,
          inject: [PostgresPlayerSessionRepository, RegistrationJwtSigner],
          useFactory: (
            repository: PostgresPlayerSessionRepository,
            signer: RegistrationJwtSigner,
          ) => new AdminSessionsService(repository, signer),
        },
        {
          provide: AdminLoginService,
          inject: [
            TransactionRunner,
            PostgresLoginAccountRepository,
            PostgresAdminIdentityRepository,
            PostgresAdminChallengeRepository,
            RegistrationPasswords,
            SecurityMailProtection,
            AdminSessionsService,
          ],
          useFactory: (
            runner: TransactionRunner,
            accounts: PostgresLoginAccountRepository,
            identities: PostgresAdminIdentityRepository,
            challenges: PostgresAdminChallengeRepository,
            passwords: RegistrationPasswords,
            protection: SecurityMailProtection,
            sessions: AdminSessionsService,
          ) =>
            new AdminLoginService({
              runner,
              accounts,
              identities,
              challenges,
              passwords,
              protection,
              sessions,
            }),
        },
        {
          provide: AdminLoginApplication,
          inject: [
            AdminLoginService,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
          ],
          useFactory: (
            login: AdminLoginService,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
          ) => new AdminLoginApplication({ login, idempotency, unitOfWork }),
        },
        {
          provide: PasswordRecoveryService,
          inject: [
            PostgresLoginAccountRepository,
            PostgresPasswordRepository,
            SecurityMailProtection,
          ],
          useFactory: (
            accounts: PostgresLoginAccountRepository,
            recoveries: PostgresPasswordRepository,
            protection: SecurityMailProtection,
          ) =>
            new PasswordRecoveryService({ accounts, recoveries, protection }),
        },
        {
          provide: PasswordRecoveryApplication,
          inject: [
            PasswordRecoveryService,
            RegistrationPasswords,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
          ],
          useFactory: (
            recovery: PasswordRecoveryService,
            passwords: RegistrationPasswords,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
          ) =>
            new PasswordRecoveryApplication({
              recovery,
              passwords,
              idempotency,
              unitOfWork,
            }),
        },
        {
          provide: EmailConfirmationApplication,
          inject: [
            SecurityMailProtection,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
          ],
          useFactory: (
            protection: SecurityMailProtection,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
          ) =>
            new EmailConfirmationApplication({
              emails: new EmailRectification(protection),
              idempotency,
              unitOfWork,
            }),
        },
        {
          provide: PlayerPasswordChangeService,
          inject: [
            TransactionRunner,
            PostgresPasswordRepository,
            PostgresSessionAccessRepository,
            RegistrationPasswords,
            CredentialAttemptLimiter,
          ],
          useFactory: (
            runner: TransactionRunner,
            credentials: PostgresPasswordRepository,
            sessions: PostgresSessionAccessRepository,
            passwords: RegistrationPasswords,
            limiter: CredentialAttemptLimiter,
          ) =>
            new PlayerPasswordChangeService({
              runner,
              credentials,
              sessions,
              passwords,
              limiter,
            }),
        },
        {
          provide: CredentialAttemptLimiter,
          useFactory: () => new CredentialAttemptLimiter(),
        },
        {
          provide: SessionReauthentication,
          inject: [
            TransactionRunner,
            PostgresSessionIdentityRepository,
            RegistrationPasswords,
            CredentialAttemptLimiter,
          ],
          useFactory: (
            runner: TransactionRunner,
            identities: PostgresSessionIdentityRepository,
            passwords: RegistrationPasswords,
            limiter: CredentialAttemptLimiter,
          ) =>
            new SessionReauthentication({
              runner,
              identities,
              passwords,
              limiter,
            }),
        },
        {
          provide: PlayerLogoutService,
          inject: [TransactionRunner, PostgresSessionAccessRepository],
          useFactory: (
            runner: TransactionRunner,
            sessions: PostgresSessionAccessRepository,
          ) => new PlayerLogoutService({ runner, sessions }),
        },
        {
          provide: PlayerSessionView,
          inject: [
            PostgresPlayerProfileRepository,
            PostgresPlayerAccountStateRepository,
            PlayerAcceptanceAccessService,
          ],
          useFactory: (
            profiles: PostgresPlayerProfileRepository,
            states: PostgresPlayerAccountStateRepository,
            acceptances: PlayerAcceptanceAccessService,
          ) => new PlayerSessionView({ profiles, states, acceptances }),
        },
        {
          provide: PlayerRefreshService,
          inject: [
            PostgresSessionAccessRepository,
            RegistrationPlayerSessionsService,
            PlayerSessionView,
          ],
          useFactory: (
            sessions: PostgresSessionAccessRepository,
            access: RegistrationPlayerSessionsService,
            view: PlayerSessionView,
          ) => new PlayerRefreshService({ sessions, access, view }),
        },
        {
          provide: PlayerRefreshApplication,
          inject: [
            PlayerRefreshService,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
          ],
          useFactory: (
            refresh: PlayerRefreshService,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
          ) =>
            new PlayerRefreshApplication({ refresh, idempotency, unitOfWork }),
        },
        {
          provide: PlayerLoginApplication,
          inject: [
            PlayerLoginService,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
          ],
          useFactory: (
            login: PlayerLoginService,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
          ) => new PlayerLoginApplication({ login, idempotency, unitOfWork }),
        },
        {
          provide: RegistrationApplication,
          inject: [
            RegistrationCommands,
            RegistrationPasswords,
            PublicRegistrationIdempotency,
            RegistrationUnitOfWork,
            RegistrationLegalReader,
          ],
          useFactory: (
            commands: RegistrationCommands,
            passwords: RegistrationPasswords,
            idempotency: PublicRegistrationIdempotency,
            unitOfWork: RegistrationUnitOfWork,
            legalReader: RegistrationLegalReader,
          ) =>
            new RegistrationApplication({
              commands,
              passwords,
              idempotency,
              unitOfWork,
              legalReader,
            }),
        },
      ],
    };
  }
}
