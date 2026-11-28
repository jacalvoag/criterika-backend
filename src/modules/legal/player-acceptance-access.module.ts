import { Module } from '@nestjs/common';
import { registrationSettings } from '../../config/registration-settings.js';
import { PlayerAcceptanceAccessService } from './player-acceptance-access.service.js';
import { RegistrationLegalService } from './registration-legal.service.js';
import { PostgresLegalAcceptanceRepository } from './repositories/legal-acceptance.repository.js';
import {
  PostgresLegalRegistrationRepository,
  type RegistrationPrivacyConfiguration,
} from './repositories/registration-legal.repository.js';

const LEGAL_PRIVACY_CONFIGURATION = Symbol('LEGAL_PRIVACY_CONFIGURATION');

/** Repositories stay internal; consumers import this module for the service only. */
@Module({
  providers: [
    {
      provide: LEGAL_PRIVACY_CONFIGURATION,
      useFactory: () => registrationSettings(process.env).privacy,
    },
    {
      provide: PostgresLegalRegistrationRepository,
      inject: [LEGAL_PRIVACY_CONFIGURATION],
      useFactory: (privacy: RegistrationPrivacyConfiguration) =>
        new PostgresLegalRegistrationRepository(privacy),
    },
    {
      provide: PostgresLegalAcceptanceRepository,
      inject: [PostgresLegalRegistrationRepository],
      useFactory: (legal: PostgresLegalRegistrationRepository) =>
        new PostgresLegalAcceptanceRepository(
          new RegistrationLegalService(legal),
        ),
    },
    {
      provide: PlayerAcceptanceAccessService,
      inject: [
        PostgresLegalRegistrationRepository,
        PostgresLegalAcceptanceRepository,
      ],
      useFactory: (
        documents: PostgresLegalRegistrationRepository,
        acceptances: PostgresLegalAcceptanceRepository,
      ) => new PlayerAcceptanceAccessService(documents, acceptances),
    },
  ],
  exports: [PlayerAcceptanceAccessService],
})
export class PlayerAcceptanceAccessModule {}
