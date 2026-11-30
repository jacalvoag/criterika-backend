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

const integrationEnabled = process.env['EVOLUTION_SHOP_HTTP_TEST'] === '1';

/** Players and card from database/fixtures/01_flujo_jugable.sql. */
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
/** No acceptance is recorded for this player. */
const PENDING = '00000000-0000-4000-8000-000000000012';
const CARD = '00000000-0000-4000-8000-000000006000';
const APPROVAL = '00000000-0000-4000-8000-000000008001';
const TERMS = '00000000-0000-4000-8000-0000000000a1';
const PRIVACY = '00000000-0000-4000-8000-0000000000a2';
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
  'compra de evoluciones HTTP con PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let tokens: Record<string, string>;

    async function asMaintenance(sql: string, params: unknown[] = []) {
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Prueba HTTP de evoluciones')",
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

    async function issue(accountId: string) {
      const runner = app.get(TransactionRunner);
      const sessions = app.get(RegistrationPlayerSessionsService);
      return runner.run(
        { tipo: 'JUGADOR', actorId: accountId, requestId: randomUUID() },
        (tx) => sessions.issueForNewPlayer(tx, accountId, new Date()),
      );
    }

    async function accept(accountId: string) {
      const id = randomUUID();
      await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, async (tx) => {
          await tx.query(
            `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
             VALUES($1,$2,$3,$4,true,true,now(),'192.0.2.20')`,
            [id, accountId, TERMS, PRIVACY],
          );
          await tx.query(
            'INSERT INTO criterika.aceptacion_finalidades(aceptacion_id,aviso_version_id,finalidad_codigo) VALUES($1,$2,$3)',
            [id, PRIVACY, 'cuenta'],
          );
        });
    }

    /** Only the balance changes between cases; the cases run in order. */
    async function setGems(gems: number) {
      await asMaintenance(
        'UPDATE criterika.estados_jugador SET gemas_saldo=$2::bigint WHERE cuenta_id=$1',
        [PLAYER, gems],
      );
    }

    async function effects() {
      const { rows } = await operator.query(
        `SELECT e.gemas_saldo::int AS gemas,
         (SELECT count(*)::int FROM criterika.evoluciones_obtenidas WHERE jugador_id=$1) AS evoluciones,
         (SELECT count(*)::int FROM criterika.movimientos_gemas WHERE jugador_id=$1 AND tipo='EVOLUCION') AS movimientos,
         (SELECT count(*)::int FROM criterika.controles_idempotencia WHERE cuenta_id=$1) AS claves
         FROM criterika.estados_jugador e WHERE e.cuenta_id=$1`,
        [PLAYER],
      );
      return rows[0];
    }

    const buy = (
      token: string,
      key: string | null,
      body: unknown,
      card = CARD,
    ) => {
      const call = request(app.getHttpServer())
        .post(`/api/v1/collection/cards/${card}/evolutions`)
        .set('Authorization', `Bearer ${token}`);
      return (key ? call.set('Idempotency-Key', key) : call).send(
        body as object,
      );
    };
    const receipt = (token: string, id: string) =>
      request(app.getHttpServer())
        .get(`/api/v1/me/evolution-purchases/${id}`)
        .set('Authorization', `Bearer ${token}`);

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
      operator = new Pool({ connectionString: localOperatorUrl(), max: 4 });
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
      await operator.query(`BEGIN;
        INSERT INTO criterika.finalidades(codigo,descripcion_base,necesaria) VALUES ('cuenta','Finalidad ficticia de cuenta',true);
        INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion)
        VALUES ('${TERMS}','TERMINOS','evoluciones-1','Términos ficticios de pruebas.','CONTRACTUAL',true),
               ('${PRIVACY}','AVISO_PRIVACIDAD','evoluciones-1','Aviso ficticio de pruebas.','CONTRACTUAL',true);
        INSERT INTO criterika.documento_finalidades(documento_version_id,finalidad_codigo,descripcion_presentada)
        VALUES ('${PRIVACY}','cuenta','Finalidad ficticia presentada.');
        UPDATE criterika.versiones_documentos_legales SET sha256=sha256(convert_to(contenido_markdown,'UTF8')),
          publicada_en=now()-interval '1 day',es_vigente=true;
        COMMIT;`);
      await asMaintenance(
        'UPDATE criterika.cuentas SET correo_confirmado_en=transaction_timestamp()',
      );
      await operator.query(
        'INSERT INTO criterika.cartas_obtenidas(jugador_id,carta_id,aprobacion_origen_id) VALUES($1,$2,$3)',
        [PLAYER, CARD, APPROVAL],
      );

      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      for (const id of [PLAYER, OTHER]) await accept(id);
      tokens = {
        player: (await issue(PLAYER)).accessToken,
        other: (await issue(OTHER)).accessToken,
        pending: (await issue(PENDING)).accessToken,
      };
    });

    afterAll(async () => {
      await app?.close();
      await operator?.end();
    });

    it('saldo insuficiente y etapa no consecutiva responden 409 sin escrituras', async () => {
      await setGems(100);

      const poor = await buy(tokens.player, randomUUID(), { etapa: 1 }).expect(
        409,
      );
      expect(poor.body.code).toBe('INSUFFICIENT_GEMS');

      const skip = await buy(tokens.player, randomUUID(), { etapa: 2 }).expect(
        409,
      );
      expect(skip.body.code).toBe('EVOLUTION_ORDER_REQUIRED');
      expect(await effects()).toEqual({
        gemas: 100,
        evoluciones: 0,
        movimientos: 0,
        claves: 0,
      });
    });

    it('errores de entrada, aceptación pendiente y falta de sesión según el contrato', async () => {
      await setGems(450);

      expect(
        (await buy(tokens.player, null, { etapa: 1 }).expect(400)).body.code,
      ).toBe('IDEMPOTENCY_KEY_REQUIRED');
      expect(
        (await buy(tokens.player, randomUUID(), { etapa: 4 }).expect(422)).body
          .code,
      ).toBe('VALIDATION_FAILED');
      expect(
        (await buy(tokens.player, randomUUID(), { etapa: '1' }).expect(400))
          .body.code,
      ).toBe('INVALID_REQUEST');
      expect(
        (
          await buy(
            tokens.player,
            randomUUID(),
            { etapa: 1 },
            randomUUID(),
          ).expect(404)
        ).body.code,
      ).toBe('RESOURCE_NOT_FOUND');
      expect(
        (await buy(tokens.pending, randomUUID(), { etapa: 1 }).expect(403)).body
          .code,
      ).toBe('ACCEPTANCE_REQUIRED');
      const anonymous = await request(app.getHttpServer())
        .get(`/api/v1/me/evolution-purchases/${randomUUID()}`)
        .expect(401);
      expect(anonymous.headers['www-authenticate']).toBe('Bearer');
      expect(await effects()).toEqual({
        gemas: 450,
        evoluciones: 0,
        movimientos: 0,
        claves: 0,
      });
    });

    let firstKey = '';
    let firstBody: unknown;

    it('compra la etapa 1, responde el recibo y solo su propietario lo lee', async () => {
      firstKey = randomUUID();
      const r = await buy(tokens.player, firstKey, { etapa: 1 }).expect(201);
      firstBody = r.body;

      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.body).toMatchObject({
        cartaId: CARD,
        etapa: 1,
        gemasGastadas: 150,
        carta: { id: CARD, etapaActual: 1 },
        economia: { gemas: 300 },
      });
      expect(r.body.creadaEn).toMatch(/Z$/);
      expect(await effects()).toEqual({
        gemas: 300,
        evoluciones: 1,
        movimientos: 1,
        claves: 1,
      });

      const own = await receipt(tokens.player, r.body.id).expect(200);
      expect(own.body).toEqual(r.body);
      expect(own.headers['cache-control']).toBe('no-store');

      const foreign = await receipt(tokens.other, r.body.id).expect(404);
      expect(foreign.body.code).toBe('RESOURCE_NOT_FOUND');
    });

    it('un reintento devuelve el recibo original y otra etapa con la misma clave se rechaza', async () => {
      const replay = await buy(tokens.player, firstKey, { etapa: 1 }).expect(
        201,
      );
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(firstBody);

      const reused = await buy(tokens.player, firstKey, { etapa: 2 }).expect(
        409,
      );
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

      const owned = await buy(tokens.player, randomUUID(), {
        etapa: 1,
      }).expect(409);
      expect(owned.body.code).toBe('EVOLUTION_ALREADY_OWNED');
      expect(await effects()).toEqual({
        gemas: 300,
        evoluciones: 1,
        movimientos: 1,
        claves: 1,
      });
    });

    it('dos solicitudes simultáneas con la misma clave cobran una sola vez', async () => {
      await setGems(1000);
      const key = randomUUID();

      const results = await Promise.all([
        buy(tokens.player, key, { etapa: 2 }),
        buy(tokens.player, key, { etapa: 2 }),
      ]);

      // The second one replays or finds the first still in progress.
      for (const r of results) expect([201, 409]).toContain(r.status);
      expect(results.some((r) => r.status === 201)).toBe(true);
      expect(await effects()).toEqual({
        gemas: 650,
        evoluciones: 2,
        movimientos: 2,
        claves: 2,
      });
    });
  },
);
