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
      if (rows.length !== 54)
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

    describe('PATCH /me', () => {
      const patch = (
        token: string,
        body: unknown,
        version: number | string,
        key = randomUUID(),
      ) =>
        request(app.getHttpServer())
          .patch('/api/v1/me')
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', key)
          .set(
            'If-Match',
            typeof version === 'number' ? `"v${version}"` : version,
          )
          .send(body as object);
      const stored = async (id: string) =>
        (
          await operator.query(
            'SELECT nombre,apellidos,version::int AS version,correo_presentacion FROM criterika.cuentas WHERE id=$1',
            [id],
          )
        ).rows[0];

      it('GET, PATCH con el ETag recibido, replay y versión antigua desde la aplicación real', async () => {
        const current = await profile(tokens.player).expect(200);
        const etag = current.headers.etag as string;
        const version = current.body.version as number;
        const key = randomUUID();
        const first = await patch(
          tokens.player,
          { nombre: ' Nombre Ñ ' },
          version,
          key,
        ).expect(200);
        expect(first.body).toMatchObject({
          nombre: 'Nombre Ñ',
          version: version + 1,
        });
        expect(first.headers.etag).toBe(`"v${version + 1}"`);
        expect(first.headers['idempotency-replayed']).toBe('false');
        expect(first.headers['cache-control']).toBe('no-store');
        expect(etag).toBe(`"v${version}"`);
        const replay = await patch(
          tokens.player,
          { nombre: ' Nombre Ñ ' },
          version,
          key,
        ).expect(200);
        expect(replay.headers['idempotency-replayed']).toBe('true');
        expect(replay.headers.etag).toBe(first.headers.etag);
        expect(replay.body).toEqual(first.body);
        expect((await stored(PLAYER)).version).toBe(version + 1);
        const stale = await patch(
          tokens.player,
          { nombre: 'Otra' },
          version,
        ).expect(412);
        expect(stale.body.code).toBe('VERSION_CONFLICT');
        expect(stale.headers['content-type']).toMatch(
          /application\/problem\+json/,
        );
        expect((await stored(PLAYER)).nombre).toBe('Nombre Ñ');
      });

      it('misma clave con otro cuerpo: 409 sin segundo efecto; precondición ausente 428; formato inválido 400', async () => {
        const version = (await stored(PLAYER)).version as number;
        const key = randomUUID();
        await patch(tokens.player, { apellidos: 'Uno' }, version, key).expect(
          200,
        );
        const reused = await patch(
          tokens.player,
          { apellidos: 'Dos' },
          version,
          key,
        ).expect(409);
        expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect((await stored(PLAYER)).apellidos).toBe('Uno');
        const missing = await request(app.getHttpServer())
          .patch('/api/v1/me')
          .set('Authorization', `Bearer ${tokens.player}`)
          .set('Idempotency-Key', randomUUID())
          .send({ nombre: 'X' })
          .expect(428);
        expect(missing.body.code).toBe('IF_MATCH_REQUIRED');
        for (const bad of ['*', 'W/"v1"', '"v1", "v2"', 'v1'])
          await patch(tokens.player, { nombre: 'X' }, bad).expect(400);
        expect((await stored(PLAYER)).version).toBe(version + 1);
      });

      it('campos prohibidos y valores inválidos no modifican nada', async () => {
        const before = await stored(PLAYER);
        for (const body of [
          {},
          { correo: 'x@y.z' },
          { nombre: null },
          { rol: 'ADMINISTRADOR' },
        ])
          await patch(tokens.player, body, before.version).expect(400);
        for (const body of [{ nombre: '' }, { apellidos: 'a'.repeat(121) }])
          await patch(tokens.player, body, before.version).expect(422);
        expect(await stored(PLAYER)).toEqual(before);
      });

      it('editar no toca a otra cuenta ni se hace con el token ajeno', async () => {
        const mine = await stored(PLAYER);
        const theirs = await stored(OTHER);
        const r = await patch(
          tokens.other,
          { nombre: 'Ajena' },
          theirs.version,
        ).expect(200);
        expect(r.body.id).toBe(OTHER);
        expect(await stored(PLAYER)).toEqual(mine);
        expect((await stored(OTHER)).nombre).toBe('Ajena');
      });

      it('una sesión revocada recibe 401 con desafío, también al repetir una edición ya hecha', async () => {
        const extra = await issue(OTHER);
        const version = (await stored(OTHER)).version as number;
        const key = randomUUID();
        await patch(
          extra.accessToken,
          { nombre: 'Antes' },
          version,
          key,
        ).expect(200);
        const client = await operator.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
          );
          await client.query(
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [extra.sessionId],
          );
          await client.query('COMMIT');
        } finally {
          client.release();
        }
        const retry = await patch(
          extra.accessToken,
          { nombre: 'Antes' },
          version,
          key,
        ).expect(401);
        expect(retry.headers['www-authenticate']).toBe('Bearer');
        expect((await stored(OTHER)).nombre).toBe('Antes');
      });

      it('sin credenciales: 401 y sin cambios', async () => {
        const before = await stored(PLAYER);
        const r = await request(app.getHttpServer())
          .patch('/api/v1/me')
          .set('Idempotency-Key', randomUUID())
          .set('If-Match', `"v${before.version}"`)
          .send({ nombre: 'Sin sesión' })
          .expect(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(await stored(PLAYER)).toEqual(before);
      });

      it('el límite por IP responde 429 con Retry-After y no ejecuta la edición', async () => {
        const before = await stored(PLAYER);
        let limited: request.Response | undefined;
        for (let i = 0; i < 40 && !limited; i++) {
          const r = await patch(
            tokens.player,
            { nombre: 'Límite' },
            before.version + 1000,
          );
          if (r.status === 429) limited = r;
          else expect(r.status).toBe(412);
        }
        expect(limited).toBeDefined();
        expect(Number(limited!.headers['retry-after'])).toBeGreaterThanOrEqual(
          1,
        );
        expect(limited!.body.code).toBe('RATE_LIMITED');
        expect(await stored(PLAYER)).toEqual(before);
      });
    });
  },
);
