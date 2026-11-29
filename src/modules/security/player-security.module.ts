import { Module } from '@nestjs/common';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import {
  REGISTRATION_SETTINGS,
  RegistrationInfrastructureModule,
} from '../../infrastructure/registration/registration-infrastructure.module.js';
import type { PlayerAccessTokenKey } from './player-access-token.js';
import { PlayerAuthGuard } from './player-auth.guard.js';
import {
  PLAYER_ACCESS_TOKEN_KEY,
  PlayerSessionVerifier,
} from './player-session-verifier.js';
import { PostgresSessionAccessRepository } from './repositories/session-access.repository.js';

/**
 * The verifier uses the same key material as the session signer, taken from
 * the registration infrastructure exactly as RegistrationHttpModule does, so
 * the composition never reads the environment on its own.
 */
@Module({
  imports: [PostgresModule, RegistrationInfrastructureModule],
  providers: [
    PostgresSessionAccessRepository,
    {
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
  ],
  exports: [PlayerSessionVerifier, PlayerAuthGuard],
})
export class PlayerSecurityModule {}
