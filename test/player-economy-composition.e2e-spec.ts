import { generateKeyPairSync } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { POSTGRES_POOL } from '../src/database/postgres.pool.js';
import { RegistrationJwtSigner } from '../src/infrastructure/registration/registration-crypto.js';
import {
  REGISTRATION_SETTINGS,
  RegistrationInfrastructureModule,
} from '../src/infrastructure/registration/registration-infrastructure.module.js';
import { PlayerEconomyModule } from '../src/modules/economy/player-economy.module.js';
import { PLAYER_ACCESS_TOKEN_KEY } from '../src/modules/security/player-session-verifier.js';

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

@Module({
  providers: [
    { provide: RegistrationJwtSigner, useValue: { publicKey } },
    {
      provide: REGISTRATION_SETTINGS,
      useValue: { jwtIssuer: 'i', jwtAudience: 'a', jwtKeyId: 'k' },
    },
  ],
  exports: [RegistrationJwtSigner, REGISTRATION_SETTINGS],
})
class TestRegistrationInfrastructureModule {}

describe('composición de PlayerEconomyModule', () => {
  let app: INestApplication;

  beforeEach(async () => {
    // Regression: the player verifier used to read JWT settings from the
    // environment directly, so overriding the registration infrastructure broke
    // the composition. No registration variable is set here.
    for (const [key, value] of Object.entries({
      NODE_ENV: 'test',
      DB_HOST: '127.0.0.1',
      DB_NAME: 'criterika_prueba',
      DB_USER: 'criterika_api_prueba',
      DB_PASSWORD: 'ficticia',
      DB_TLS_MODE: 'disable-local',
      DB_CA_FILE: '',
      JWT_PRIVATE_KEY_FILE: '',
      IDEMPOTENCY_HMAC_KEY_BASE64: '',
    }))
      vi.stubEnv(key, value);
    const module = await Test.createTestingModule({
      imports: [PlayerEconomyModule],
    })
      .overrideModule(RegistrationInfrastructureModule)
      .useModule(TestRegistrationInfrastructureModule)
      .overrideProvider(POSTGRES_POOL)
      .useValue({
        query: vi.fn().mockResolvedValue({
          rows: [
            {
              version: 180006,
              schema_ready: true,
              role_allowed: true,
              tls: false,
              tls_version: null,
            },
          ],
        }),
        end: vi.fn().mockResolvedValue(undefined),
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it('toma la llave del verificador del firmante y la configuración inyectados', () => {
    expect(app.get(PLAYER_ACCESS_TOKEN_KEY)).toEqual({
      publicKey,
      issuer: 'i',
      audience: 'a',
      keyId: 'k',
    });
  });

  it.each(['economy', 'progress', 'gem-movements'])(
    'GET /me/%s queda registrada y exige token',
    async (path) => {
      const r = await request(app.getHttpServer())
        .get(`/api/v1/me/${path}`)
        .expect(401);
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
    },
  );
});
