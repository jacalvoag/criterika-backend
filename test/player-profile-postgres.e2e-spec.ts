import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const integrationEnabled = process.env['PLAYER_PROFILE_HTTP_TEST'] === '1';

/** Players from database/fixtures/01_flujo_jugable.sql. */
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function localOperatorUrl(): string {
  const value = process.env['PERSISTENCE_TEST_ADMIN_URL'] ?? '';
  const u = new URL(value);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    u.pathname !== `/${process.env['DB_NAME']}`
  )
    throw new Error('La prueba HTTP requiere una base local desechable.');
  return value;
}

describe.skipIf(!integrationEnabled)(
  'perfil propio HTTP con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let tokens: { player: string; other: string };
    let sessions: { player: string; other: string };

    async function issue(accountId: string) {
      return app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: accountId, requestId: randomUUID() },
          (tx) =>
            app
              .get(RegistrationPlayerSessionsService)
              .issueForNewPlayer(tx, accountId, new Date()),
        );
    }
    const profile = (token?: string) => {
      const call = request(app.getHttpServer()).get('/api/v1/me');
      return token ? call.set('Authorization', `Bearer ${token}`) : call;
    };

    beforeAll(async () => {
      if (
        process.env['NODE_ENV'] !== 'test' ||
        !['127.0.0.1', 'localhost', '::1'].includes(
          process.env['DB_HOST'] ?? '',
        ) ||
        !/^criterika_prueba_[a-z0-9_]+$/.test(process.env['DB_NAME'] ?? '')
      )
        throw new Error('La prueba HTTP requiere una base local desechable.');
      operator = new Pool({ connectionString: localOperatorUrl(), max: 2 });
      const { rows } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (rows.length !== 53)
        throw new Error('Preparar la base desechable con migración 0001.');
      await operator.query(
        'TRUNCATE ' +
          rows
            .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
            .join(',') +
          ' CASCADE',
      );
      await seedTaskStates(operator);
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/01_flujo_jugable.sql', import.meta.url),
          'utf8',
        ),
      );
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      const player = await issue(PLAYER);
      const other = await issue(OTHER);
      tokens = { player: player.accessToken, other: other.accessToken };
      sessions = { player: player.sessionId, other: other.sessionId };
    });

    afterAll(async () => {
      await app?.close();
      await operator?.end();
    });

    it('la ruta está registrada en la aplicación real y responde el perfil del dueño del token', async () => {
      const r = await profile(tokens.player).expect(200);
      expect(r.headers['content-type']).toMatch(/application\/json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.body.id).toBe(PLAYER);
      expect(Object.keys(r.body).sort()).toEqual([
        'apellidos',
        'avatarMediaId',
        'correo',
        'creadaEn',
        'estado',
        'fechaNacimiento',
        'id',
        'nombre',
        'suspensionHasta',
        'version',
      ]);
      expect(r.headers.etag).toBe(`"v${r.body.version}"`);
      const other = await profile(tokens.other).expect(200);
      expect(other.body.id).toBe(OTHER);
    });

    it('sin credenciales o con un token inválido: 401 con desafío y sin datos', async () => {
      for (const call of [profile(), profile('no-es-un-token')]) {
        const r = await call.expect(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
      }
    });

    it('una sesión revocada deja de leer el perfil', async () => {
      const revoked = await issue(OTHER);
      await request(app.getHttpServer())
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${revoked.accessToken}`)
        .expect(200);
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
        );
        await client.query(
          'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
          [revoked.sessionId],
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const r = await profile(revoked.accessToken).expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(sessions.other).not.toBe(revoked.sessionId);
    });

    it('parámetros no declarados: 400 problem+json', async () => {
      const r = await request(app.getHttpServer())
        .get('/api/v1/me?cuenta=otra')
        .set('Authorization', `Bearer ${tokens.player}`)
        .expect(400);
      expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(r.body.code).toBe('INVALID_REQUEST');
    });
  },
);
