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

const integrationEnabled = process.env['PLAYER_ACCEPTANCES_HTTP_TEST'] === '1';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const TERMS = '00000000-0000-4000-8000-000000000101';
const NOTICE = '00000000-0000-4000-8000-000000000102';
const body = {
  terminosVersionId: TERMS,
  avisoVersionId: NOTICE,
  aceptaTerminos: true,
  reconoceAvisoPresentado: true,
  consienteFinalidadesIds: ['cuenta'],
};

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
  'aceptaciones propias HTTP con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let token: string;
    const post = (payload: unknown = body, key = randomUUID()) =>
      request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key)
        .send(payload as object);
    const history = () =>
      request(app.getHttpServer())
        .get('/api/v1/me/acceptances')
        .set('Authorization', `Bearer ${token}`);
    const rows = async () =>
      (
        await operator.query(
          'SELECT id,cuenta_id,host(ip) AS ip,aceptada_en FROM criterika.aceptaciones_legales',
        )
      ).rows;

    beforeAll(async () => {
      if (
        process.env['NODE_ENV'] !== 'test' ||
        !['127.0.0.1', 'localhost', '::1'].includes(
          process.env['DB_HOST'] ?? '',
        ) ||
        !/^criterika_prueba_[a-z0-9_]+$/.test(process.env['DB_NAME'] ?? '')
      )
        throw new Error('La prueba HTTP requiere una base local desechable.');
      vi.stubEnv('PRIVACY_RESPONSIBLE_NAME', 'Responsable ficticio');
      vi.stubEnv('PRIVACY_CONTACT_EMAIL', 'ficticio@example.invalid');
      vi.stubEnv('PRIVACY_POSTAL_ADDRESS', 'Domicilio ficticio');
      operator = new Pool({ connectionString: localOperatorUrl(), max: 2 });
      const { rows: tables } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (tables.length !== 54)
        throw new Error('Preparar la base desechable con migración 0001.');
      await operator.query(
        'TRUNCATE ' +
          tables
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
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ).replace(
          /INSERT INTO criterika.cuentas[\s\S]*?FROM generate_series\(1,3\) n;/,
          '',
        ),
      );
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      const issued = await app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
          (tx) =>
            app
              .get(RegistrationPlayerSessionsService)
              .issueForNewPlayer(tx, PLAYER, new Date()),
        );
      token = issued.accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    it('historial vacío, alta explícita, replay y lectura coherente', async () => {
      const empty = await history().expect(200);
      expect(empty.body).toEqual({ items: [], nextCursor: null });
      expect(empty.headers['cache-control']).toBe('no-store');
      const key = randomUUID();
      const started = Date.now();
      const created = await post(body, key).expect(201);
      expect(created.headers['idempotency-replayed']).toBe('false');
      expect(created.body).toMatchObject({
        usuarioId: PLAYER,
        terminosVersionId: TERMS,
        avisoVersionId: NOTICE,
        consienteFinalidadesIds: ['cuenta'],
      });
      expect(Date.parse(created.body.aceptadaEn)).toBeGreaterThanOrEqual(
        started - 1000,
      );
      const replay = await post(body, key).expect(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(created.body);
      expect(await rows()).toHaveLength(1);
      const read = await history().expect(200);
      expect(read.body.items).toEqual([created.body]);
    });

    it('la IP y la fecha son las del servidor aunque el cliente las declare', async () => {
      const before = (await rows()).length;
      await post({
        ...body,
        ip: '203.0.113.9',
        aceptadaEn: '2001-01-01T00:00:00Z',
      }).expect(422);
      const spoofed = await request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', randomUUID())
        .set('X-Forwarded-For', '203.0.113.9')
        .set('Forwarded', 'for=203.0.113.10')
        .set('X-Real-IP', '203.0.113.11')
        .send(body)
        .expect(201);
      expect(spoofed.body.ip).not.toContain('203.0.113');
      expect(spoofed.body.ip).toMatch(/^(127\.0\.0\.1|::1)$/);
      expect((await rows()).length).toBe(before + 1);
    });

    it('JSON inválido y falta de credenciales no tocan los datos', async () => {
      const before = (await rows()).length;
      const bad = await request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', randomUUID())
        .set('Content-Type', 'application/json')
        .send('{"aceptaTerminos":tr');
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('INVALID_REQUEST');
      const anonymous = await request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Idempotency-Key', randomUUID())
        .send(body);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers['www-authenticate']).toBe('Bearer');
      expect((await rows()).length).toBe(before);
    });

    it('versiones que no son las vigentes: 409 LEGAL_VERSION_OUTDATED sin evidencia', async () => {
      const before = (await rows()).length;
      const r = await post({ ...body, terminosVersionId: randomUUID() }).expect(
        409,
      );
      expect(r.body.code).toBe('LEGAL_VERSION_OUTDATED');
      expect((await rows()).length).toBe(before);
    });
  },
);
