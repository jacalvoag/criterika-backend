import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, Module } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { POSTGRES_POOL } from '../src/database/postgres.pool.js';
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
import { ADMIN_ACCESS_TOKEN_KEY } from '../src/modules/security/admin-session-verifier.js';
import type { PlayerAccessTokenKey } from '../src/modules/security/player-access-token.js';

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const TEST_JWT = {
  issuer: 'criterika-prueba',
  playerAudience: 'criterika-jugador-prueba',
  adminAudience: 'criterika-admin-prueba',
  keyId: 'clave-prueba',
} as const;

const TEST_ADMIN_ACCESS_TOKEN_KEY: PlayerAccessTokenKey = {
  publicKey,
  issuer: TEST_JWT.issuer,
  audience: TEST_JWT.adminAudience,
  keyId: TEST_JWT.keyId,
};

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
      useValue: { publicKey },
    },
    {
      provide: REGISTRATION_SETTINGS,
      useValue: {
        jwtIssuer: TEST_JWT.issuer,
        jwtAudience: TEST_JWT.playerAudience,
        jwtAdminAudience: TEST_JWT.adminAudience,
        jwtKeyId: TEST_JWT.keyId,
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
class TestRegistrationInfrastructureModule {}

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    // Las pruebas HTTP iniciales no dependen de credenciales ni de una BD real.
    for (const [key, value] of Object.entries({
      NODE_ENV: 'test',
      DB_HOST: '127.0.0.1',
      DB_NAME: 'criterika_prueba',
      DB_USER: 'criterika_api_prueba',
      DB_PASSWORD: 'ficticia',
      DB_TLS_MODE: 'disable-local',
      DB_CA_FILE: '',
      DB_PORT: '5432',
      DB_POOL_MAX: '10',
      PORT: '3000',
    }))
      vi.stubEnv(key, value);
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideModule(RegistrationInfrastructureModule)
      .useModule(TestRegistrationInfrastructureModule)
      .overrideProvider(ADMIN_ACCESS_TOKEN_KEY)
      .useValue(TEST_ADMIN_ACCESS_TOKEN_KEY)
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

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  it('el verificador administrativo usa la clave y la audiencia administrativa de prueba', () => {
    const key = app.get(ADMIN_ACCESS_TOKEN_KEY, { strict: false });
    expect(key).toEqual(TEST_ADMIN_ACCESS_TOKEN_KEY);
    expect(key.audience).not.toBe(TEST_JWT.playerAudience);
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('activa la disponibilidad pública en la composición real', async () => {
    const r = await request(app.getHttpServer())
      .get('/api/v1/health')
      .expect(200);
    expect(r.body.estado).toBe('OK');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('compone heartbeat con autenticación real', async () => {
    const r = await request(app.getHttpServer())
      .post('/api/v1/attempts/5a3d816f-a27e-4ebf-8183-cf6071829304/heartbeats')
      .expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('compone la vista previa del nivel con autenticación real', async () => {
    const r = await request(app.getHttpServer())
      .get('/api/v1/levels/5a3d816f-a27e-4ebf-8183-cf6071829304')
      .expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('monta los servicios de intentos con autenticación real', async () => {
    const http = request(app.getHttpServer());
    const id = '5a3d816f-a27e-4ebf-8183-cf6071829304';
    for (const call of [
      http.get('/api/v1/me/attempts/current'),
      http.get('/api/v1/me/attempts'),
      http.get(`/api/v1/attempts/${id}`),
      http.get(`/api/v1/attempts/${id}/execution`),
      http.post(`/api/v1/levels/${id}/attempts`),
      http.post(`/api/v1/attempts/${id}/abandonments`),
      http.post(`/api/v1/attempts/${id}/executions/${id}/answers`),
    ]) {
      const response = await call.expect(401);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('compone las dos rutas de auditoría administrativa con sus guardas reales', async () => {
    for (const path of [
      '/api/v1/admin/audit-events',
      '/api/v1/admin/audit-events/5a3d816f-a27e-4ebf-8183-cf6071829304',
    ]) {
      const r = await request(app.getHttpServer()).get(path).expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
    }
    await request(app.getHttpServer())
      .post('/api/v1/admin/audit-events')
      .expect(404);
  });

  it('compone las dos rutas del diccionario del jugador con sus guardas reales', async () => {
    for (const path of [
      '/api/v1/dictionary/terms',
      '/api/v1/dictionary/terms/5a3d816f-a27e-4ebf-8183-cf6071829304',
    ]) {
      const r = await request(app.getHttpServer()).get(path).expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
    }
    await request(app.getHttpServer())
      .post('/api/v1/dictionary/terms')
      .expect(404);
  });

  it('compone las dos rutas de la colección del jugador con sus guardas reales', async () => {
    for (const path of [
      '/api/v1/collection/cards',
      '/api/v1/collection/cards/5a3d816f-a27e-4ebf-8183-cf6071829304',
    ]) {
      const r = await request(app.getHttpServer()).get(path).expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
    }
    await request(app.getHttpServer())
      .post('/api/v1/collection/cards')
      .expect(404);
  });

  it('compone la ruta del camino de aprendizaje con sus guardas reales', async () => {
    const r = await request(app.getHttpServer())
      .get('/api/v1/learning/path')
      .expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['cache-control']).toBe('no-store');
    await request(app.getHttpServer())
      .post('/api/v1/learning/path')
      .expect(404);
  });

  it('compone la creación y la edición administrativa de borradores con sus guardas reales', async () => {
    const key = '7b7d4c5e-9b0a-4a55-8a3e-2f1d0c9b8a71';
    const calls = [
      request(app.getHttpServer())
        .post('/api/v1/admin/legal/documents')
        .set('Idempotency-Key', key)
        .send({}),
      request(app.getHttpServer())
        .put(
          '/api/v1/admin/legal/documents/5a3d816f-a27e-4ebf-8183-cf6071829304',
        )
        .set('Idempotency-Key', key)
        .set('If-Match', '"v1"')
        .send({}),
    ];
    for (const call of calls) {
      const r = await call.expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });

  it('compone las dos rutas administrativas de documentos legales con sus guardas reales', async () => {
    for (const path of [
      '/api/v1/admin/legal/documents',
      '/api/v1/admin/legal/documents/5a3d816f-a27e-4ebf-8183-cf6071829304',
    ]) {
      const r = await request(app.getHttpServer()).get(path).expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });

  it('compone la ruta de estado de mantenimiento con sus guardas reales', async () => {
    const r = await request(app.getHttpServer())
      .get('/api/v1/admin/maintenance/status')
      .expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['cache-control']).toBe('no-store');
    await request(app.getHttpServer())
      .post('/api/v1/admin/maintenance/status')
      .expect(404);
  });

  it('activa la consulta legal con el limitador real de registro', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/legal/documents/current')
      .expect(503)
      .expect('Content-Type', /application\/problem\+json/);
  });

  it('limita los inicios de registro desde la misma dirección', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/registrations')
        .send({})
        .expect(400);
    }
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/registrations')
      .send({})
      .expect(429);
    expect(response.body.code).toBe('RATE_LIMITED');
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
  });

  describe('JSON inválido en la composición real', () => {
    const FAKE = 'VALOR-SENSIBLE-FICTICIO';
    const truncated = `{"nombre":"${FAKE}"`;
    const invalid = `{"nombre":"${FAKE}",}`;
    const expectInvalid = (r: request.Response) => {
      expect(r.status).toBe(400);
      expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.code).toBe('INVALID_REQUEST');
      expect(r.headers['x-request-id']).toBe(r.body.requestId);
      expect(r.text).not.toContain(FAKE);
      expect(r.text).not.toMatch(
        /position|line \d|SyntaxError|at .*\.js|Unexpected/,
      );
    };
    const patch = (body: string, token?: string) => {
      const r = request(app.getHttpServer())
        .patch('/api/v1/me')
        .set('Content-Type', 'application/json')
        .set('If-Match', '"v1"');
      return (token ? r.set('Authorization', `Bearer ${token}`) : r).send(body);
    };

    it.each([
      ['truncado', truncated],
      ['inválido', invalid],
    ])(
      'PATCH /me con JSON %s sin token responde INVALID_REQUEST',
      async (_n, body) => {
        expectInvalid(await patch(body));
      },
    );

    it('PATCH /me con JSON inválido y token cualquiera no llega a la autenticación', async () => {
      expectInvalid(await patch(truncated, 'token-cualquiera'));
    });

    it('otra ruta existente con JSON inválido responde igual', async () => {
      expectInvalid(
        await request(app.getHttpServer())
          .post('/api/v1/auth/registrations')
          .set('Content-Type', 'application/json')
          .send(truncated),
      );
    });

    it('cada respuesta lleva una correlación distinta', async () => {
      const a = await patch(truncated);
      const b = await patch(truncated);
      expect(a.body.requestId).not.toBe(b.body.requestId);
    });

    it('JSON válido conserva el flujo normal (401 sin token) y no se vuelve INVALID_REQUEST', async () => {
      const r = await patch('{"nombre":"Ana"}');
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('conserva 413 para cuerpos demasiado grandes', async () => {
      const r = await patch(JSON.stringify({ nombre: 'x'.repeat(200_000) }));
      expect(r.status).toBe(413);
    });

    it('las aceptaciones propias están montadas con su límite y su autenticación', async () => {
      const get = await request(app.getHttpServer()).get(
        '/api/v1/me/acceptances',
      );
      expect(get.status).toBe(401);
      expect(get.headers['www-authenticate']).toBe('Bearer');
      expect(get.headers['cache-control']).toBe('no-store');
      expect(get.body.code).toBe('AUTHENTICATION_REQUIRED');
      const post = await request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Content-Type', 'application/json')
        .send('{"aceptaTerminos":tr');
      expect(post.status).toBe(400);
      expect(post.body.code).toBe('INVALID_REQUEST');
    });

    it('el límite de aceptaciones se aplica antes de autenticar y no afecta a otras rutas', async () => {
      let last = 0;
      let retry = '';
      for (let i = 0; i < 61; i += 1) {
        const r = await request(app.getHttpServer()).get(
          '/api/v1/me/acceptances',
        );
        last = r.status;
        retry = String(r.headers['retry-after'] ?? '');
      }
      expect(last).toBe(429);
      expect(Number(retry)).toBeGreaterThan(0);
      await request(app.getHttpServer()).get('/api/v1/me').expect(401);
    });

    it('conserva la respuesta de salud y la 401 de rutas protegidas', async () => {
      await request(app.getHttpServer()).get('/api/v1/health').expect(200);
      await request(app.getHttpServer()).get('/api/v1/me').expect(401);
    });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });
});
