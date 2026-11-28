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
import { PlayerLoginApplication } from './player-login-application.js';
import { PlayerLoginHttpController } from './player-login-http.controller.js';
import { PlayerLoginService } from './player-login.js';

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
      imports: [RegistrationInfrastructureModule],
      controllers: [RegistrationHttpController, PlayerLoginHttpController],
      providers: [
        limiter,
        PostgresLoginAccountRepository,
        PostgresPlayerProfileRepository,
        PostgresPlayerAccountStateRepository,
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
