import { Module } from '@nestjs/common';
import { registrationSettings } from '../../config/registration-settings.js';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import type { PlayerAccessTokenKey } from './player-access-token.js';
import { PlayerAuthGuard } from './player-auth.guard.js';
import {
  PLAYER_ACCESS_TOKEN_KEY,
  PlayerSessionVerifier,
} from './player-session-verifier.js';
import { PostgresSessionAccessRepository } from './repositories/session-access.repository.js';

/** Public key derived exactly as the registration signer does; the private key stays in memory only here. */
export function playerAccessTokenKey(
  env: Record<string, unknown>,
): PlayerAccessTokenKey {
  const s = registrationSettings(env);
  const signer = new RegistrationJwtSigner(
    s.jwtPrivateKey,
    s.jwtIssuer,
    s.jwtAudience,
    s.jwtKeyId,
  );
  return {
    publicKey: signer.publicKey,
    issuer: s.jwtIssuer,
    audience: s.jwtAudience,
    keyId: s.jwtKeyId,
  };
}

@Module({
  imports: [PostgresModule],
  providers: [
    PostgresSessionAccessRepository,
    {
      provide: PLAYER_ACCESS_TOKEN_KEY,
      useFactory: () => playerAccessTokenKey(process.env),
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
