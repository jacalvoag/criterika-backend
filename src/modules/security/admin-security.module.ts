import { Module } from '@nestjs/common';
import { registrationSettings } from '../../config/registration-settings.js';
import { PostgresModule } from '../../database/postgres.module.js';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import { AdminAuthGuard, AdminPermissionGuard } from './admin-auth.guard.js';
import {
  ADMIN_ACCESS_TOKEN_KEY,
  AdminSessionVerifier,
} from './admin-session-verifier.js';
import type { PlayerAccessTokenKey } from './player-access-token.js';
import { PostgresSessionAccessRepository } from './repositories/session-access.repository.js';

/** Public key of the administrator audience, derived like the signer derives it. */
export function adminAccessTokenKey(
  env: Record<string, unknown>,
): PlayerAccessTokenKey {
  const s = registrationSettings(env);
  const signer = new RegistrationJwtSigner(
    s.jwtPrivateKey,
    s.jwtIssuer,
    s.jwtAudience,
    s.jwtKeyId,
    s.jwtAdminAudience,
  );
  return {
    publicKey: signer.publicKey,
    issuer: s.jwtIssuer,
    audience: s.jwtAdminAudience,
    keyId: s.jwtKeyId,
  };
}

/** For modules that expose administrator routes: import it and use RequireAdminPermission. */
@Module({
  imports: [PostgresModule],
  providers: [
    PostgresSessionAccessRepository,
    {
      provide: ADMIN_ACCESS_TOKEN_KEY,
      useFactory: () => adminAccessTokenKey(process.env),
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
  ],
  exports: [AdminSessionVerifier, AdminAuthGuard, AdminPermissionGuard],
})
export class AdminSecurityModule {}
