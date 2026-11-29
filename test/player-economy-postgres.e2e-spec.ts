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

const integrationEnabled = process.env['PLAYER_ECONOMY_HTTP_TEST'] === '1';

/** Players from database/fixtures/01_flujo_jugable.sql. */
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
/** Player account created by this test without estados_jugador. */
const STATELESS = '00000000-0000-4000-8000-0000000000e1';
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
  'economía y progreso HTTP con PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let tokens: Record<string, string>;

    async function issue(accountId: string) {
      const runner = app.get(TransactionRunner);
      const sessions = app.get(RegistrationPlayerSessionsService);
      return runner.run(
        { tipo: 'JUGADOR', actorId: accountId, requestId: randomUUID() },
        (tx) => sessions.issueForNewPlayer(tx, accountId, new Date()),
      );
    }

    async function asMaintenance(sql: string, params: unknown[] = []) {
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Prueba HTTP de economía')",
        );
        await client.query(sql, params);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    const get = (path: string, token?: string) => {
      const call = request(app.getHttpServer()).get(`/api/v1/me/${path}`);
      return token ? call.set('Authorization', `Bearer ${token}`) : call;
    };

    beforeAll(async () => {
      if (
        process.env['NODE_ENV'] !== 'test' ||
        !['127.0.0.1', 'localhost', '::1'].includes(
          process.env['DB_HOST'] ?? '',
        ) ||
        !/^criterika_prueba_[a-z0-9_]+$/.test(process.env['DB_NAME'] ?? '')
      ) {
        throw new Error('La prueba HTTP requiere una base local desechable.');
      }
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
      await asMaintenance(
        'UPDATE criterika.cuentas SET correo_confirmado_en=transaction_timestamp()',
      );
      await asMaintenance(
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
         SELECT $1,'JUGADOR','sin-estado@example.invalid','sin-estado@example.invalid',contrasena_hash,'Sin','Estado','2000-01-01',now()
         FROM criterika.cuentas WHERE id=$2`,
        [STATELESS, PLAYER],
      );

      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      tokens = {
        player: (await issue(PLAYER)).accessToken,
        other: (await issue(OTHER)).accessToken,
        stateless: (await issue(STATELESS)).accessToken,
      };
    });

    afterAll(async () => {
      await app?.close();
      await operator?.end();
    });

    it('GET /me/economy responde la economía del dueño del token con no-store y requestId', async () => {
      const r = await get('economy', tokens.player).expect(200);
      expect(r.headers['content-type']).toMatch(/application\/json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.body).toMatchObject({
        gemas: 450,
        xp: 100,
        vidas: { maximo: 5, reservadas: 0 },
        racha: { zonaHoraria: expect.any(String) },
      });
      expect(r.body.vidas.totales).toBe(
        r.body.vidas.disponibles + r.body.vidas.reservadas,
      );
      expect(Date.parse(r.body.calculadaEn)).not.toBeNaN();
    });

    it('GET /me/progress responde el resumen del dueño del token', async () => {
      const r = await get('progress', tokens.player).expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body).toMatchObject({
        nivelesCompletados: 1,
        cartasObtenidas: 0,
      });
      expect(Object.keys(r.body).sort()).toEqual([
        'cartasObtenidas',
        'evolucionesObtenidas',
        'nivelesCompletados',
        'siguienteNivelId',
        'terminosDesbloqueados',
        'unidadesCompletadas',
      ]);
    });

    it('GET /me/gem-movements pagina por cursor en orden descendente', async () => {
      const first = await get('gem-movements?limit=1', tokens.player).expect(
        200,
      );
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.body.items).toHaveLength(1);
      expect(first.body.items[0]).toMatchObject({
        cantidad: 300,
        saldoPosterior: 450,
      });
      expect(typeof first.body.items[0].descripcion).toBe('string');
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await get(
        `gem-movements?limit=1&cursor=${first.body.nextCursor}`,
        tokens.player,
      ).expect(200);
      expect(
        second.body.items.map((m: { cantidad: number }) => m.cantidad),
      ).toEqual([150]);
      expect(second.body.nextCursor).toBeNull();
      const all = await get('gem-movements', tokens.player).expect(200);
      expect(all.body.items).toHaveLength(2);
      expect(JSON.stringify(all.body)).not.toMatch(/motivo|correo/);
    });

    it('un jugador no ve los movimientos ni usa el cursor de otro', async () => {
      const own = await get('gem-movements', tokens.other).expect(200);
      expect(own.body).toEqual({ items: [], nextCursor: null });
      const first = await get('gem-movements?limit=1', tokens.player).expect(
        200,
      );
      const foreign = await get(
        `gem-movements?cursor=${first.body.nextCursor}`,
        tokens.other,
      ).expect(400);
      expect(foreign.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(foreign.body).toMatchObject({
        code: 'INVALID_CURSOR',
        requestId: foreign.headers['x-request-id'],
      });
    });

    it('cursor mal formado da 400 y límites fuera de rango dan 422', async () => {
      expect(
        (await get('gem-movements?cursor=no+valido', tokens.player).expect(400))
          .body.code,
      ).toBe('INVALID_CURSOR');
      for (const limit of ['0', '101', 'abc', '01']) {
        const r = await get(
          `gem-movements?limit=${limit}`,
          tokens.player,
        ).expect(422);
        expect(r.body).toMatchObject({
          code: 'VALIDATION_FAILED',
          errors: [{ path: 'limit', code: 'OUT_OF_RANGE' }],
        });
      }
      const max = await get('gem-movements?limit=100', tokens.player).expect(
        200,
      );
      expect(max.body.items).toHaveLength(2);
    });

    it('sin token, con token vencido o con sesión revocada responde 401', async () => {
      for (const path of ['economy', 'progress', 'gem-movements']) {
        const r = await get(path).expect(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body).toMatchObject({
          code: 'AUTHENTICATION_REQUIRED',
          requestId: r.headers['x-request-id'],
        });
      }

      const sessions = app.get(RegistrationPlayerSessionsService);
      const live = await issue(PLAYER);
      const past = new Date(Date.now() - 20 * 60 * 1000);
      const expired = sessions.issueAccess(
        PLAYER,
        live.sessionId,
        past,
        live.sessionExpiresAt,
      );
      expect(
        (await get('economy', expired.accessToken).expect(401)).body.code,
      ).toBe('AUTHENTICATION_REQUIRED');

      await get('economy', live.accessToken).expect(200);
      await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${live.accessToken}`)
        .set('Idempotency-Key', randomUUID())
        .expect(204);
      expect(
        (await get('economy', live.accessToken).expect(401)).body.code,
      ).toBe('AUTHENTICATION_REQUIRED');
    });

    it('un jugador sin estado persistido responde 500 sanitizado', async () => {
      for (const path of ['economy', 'progress']) {
        const r = await get(path, tokens.stateless).expect(500);
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body).toEqual({
          type: 'about:blank',
          title: 'InternalError',
          status: 500,
          detail:
            'Error interno inesperado. No expone excepciones, datos personales ni detalles de infraestructura.',
          code: 'INTERNAL_ERROR',
          requestId: r.headers['x-request-id'],
        });
      }
    });

    it('rebasar 60 consultas por minuto responde 429 con Retry-After', async () => {
      let accepted = 0;
      let limited: request.Response | undefined;
      for (let n = 0; n < 70 && !limited; n++) {
        const r = await get('progress', tokens.player);
        if (r.status === 429) limited = r;
        else {
          expect(r.status).toBe(200);
          accepted += 1;
        }
      }
      expect(limited).toBeDefined();
      expect(accepted).toBeLessThanOrEqual(60);
      expect(limited!.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(Number(limited!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(limited!.headers['cache-control']).toBe('no-store');
      expect(limited!.body).toEqual({
        type: 'about:blank',
        title: 'TooManyRequests',
        status: 429,
        detail: 'Límite de frecuencia, intentos o reenvíos alcanzado.',
        code: 'RATE_LIMITED',
        requestId: limited!.headers['x-request-id'],
      });
      await get('economy', tokens.player).expect(200);
    });

    it('muchas solicitudes con token inválido terminan en 429', async () => {
      let limited: request.Response | undefined;
      for (let n = 0; n < 70 && !limited; n++) {
        const r = await get('gem-movements', 'no-es-un-token');
        if (r.status === 429) limited = r;
        else expect(r.status).toBe(401);
      }
      expect(limited).toBeDefined();
      expect(limited!.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(Number(limited!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(limited!.headers['cache-control']).toBe('no-store');
      expect(limited!.body).toMatchObject({
        status: 429,
        code: 'RATE_LIMITED',
        requestId: limited!.headers['x-request-id'],
      });
    });
  },
);
