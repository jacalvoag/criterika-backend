import { Module, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PublicRegistrationIdempotency } from '../src/database/public-registration-idempotency.js';
import {
  RegistrationJwtSigner,
  RegistrationPasswords,
} from '../src/infrastructure/registration/registration-crypto.js';
import { RegistrationInfrastructureModule } from '../src/infrastructure/registration/registration-infrastructure.module.js';
import { RegistrationLegalReader } from '../src/infrastructure/registration/registration-legal-reader.js';
import { RegistrationUnitOfWork } from '../src/infrastructure/registration/registration-unit-of-work.js';
import { PostgresLegalRegistrationRepository } from '../src/modules/legal/repositories/registration-legal.repository.js';
import { RegistrationLegalService } from '../src/modules/legal/registration-legal.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { generateKeyPairSync } from 'node:crypto';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { SecurityMailProtection } from '../src/infrastructure/registration/security-mail-protection.js';
import { REGISTRATION_SETTINGS } from '../src/infrastructure/registration/registration-infrastructure.module.js';
import { RegistrationCommands } from '../src/modules/auth/registration-commands.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationHttpModule } from '../src/modules/auth/registration-http.module.js';

@Module({
  providers: [
    { provide: RegistrationCommands, useValue: {} },
    { provide: RegistrationPasswords, useValue: {} },
    { provide: PublicRegistrationIdempotency, useValue: {} },
    { provide: RegistrationUnitOfWork, useValue: {} },
    { provide: RegistrationPlayerSessionsService, useValue: {} },
    { provide: TransactionRunner, useValue: {} },
    { provide: SecurityMailProtection, useValue: {} },
    {
      provide: RegistrationJwtSigner,
      useValue: {
        publicKey: generateKeyPairSync('rsa', { modulusLength: 2048 })
          .publicKey,
      },
    },
    {
      provide: REGISTRATION_SETTINGS,
      useValue: {
        jwtIssuer: 'i',
        jwtAudience: 'a',
        jwtKeyId: 'k',
        idempotencyHmac: Buffer.alloc(32, 1),
        idempotencyEncryption: Buffer.alloc(32, 2),
      },
    },
    { provide: PostgresLegalRegistrationRepository, useValue: {} },
    { provide: RegistrationLegalService, useValue: {} },
    {
      provide: RegistrationLegalReader,
      useValue: {
        getCurrentDocuments: async () => ({
          ok: false,
          reason: 'LEGAL_CONFIGURATION_MISSING',
        }),
      },
    },
  ],
  exports: [
    RegistrationCommands,
    RegistrationPasswords,
    PublicRegistrationIdempotency,
    RegistrationUnitOfWork,
    RegistrationPlayerSessionsService,
    RegistrationJwtSigner,
    REGISTRATION_SETTINGS,
    TransactionRunner,
    SecurityMailProtection,
    PostgresLegalRegistrationRepository,
    RegistrationLegalService,
    RegistrationLegalReader,
  ],
})
class TestInfrastructureModule {}

describe('RegistrationHttpModule', () => {
  let app: INestApplication;
  afterEach(async () => {
    await app?.close();
  });

  it('compone el controlador con las capacidades exportadas y exige un limitador', async () => {
    const module = await Test.createTestingModule({
      imports: [
        RegistrationHttpModule.register({
          provide: REGISTRATION_RATE_LIMITER,
          useValue: { check: async () => ({ allowed: true }) },
        }),
      ],
    })
      .overrideModule(RegistrationInfrastructureModule)
      .useModule(TestInfrastructureModule)
      .compile();
    app = module.createNestApplication();
    await app.init();
    const result = await request(app.getHttpServer())
      .get('/api/v1/legal/documents/current')
      .expect(503);
    expect(result.body.code).toBe('LEGAL_CONFIGURATION_MISSING');
  });
});
