import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const integrationEnabled = process.env['LIFE_SHOP_HTTP_TEST'] === '1';

/** Players from database/fixtures/01_flujo_jugable.sql. */
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
/** No acceptance is recorded for this player. */
const PENDING = '00000000-0000-4000-8000-000000000012';
/** Player created by this test, with an active temporary sanction. */
const SANCTIONED = '00000000-0000-4000-8000-0000000000e2';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const LEVEL = '00000000-0000-4000-8000-000000000101';
const REVISION = '00000000-0000-4000-8000-000000000200';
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
  'tienda de vidas HTTP con PostgreSQL local desechable',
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
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Prueba HTTP de la tienda de vidas')",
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

    function run(
      context: { tipo: 'SISTEMA' } | { tipo: 'ADMINISTRADOR'; actorId: string },
      work: (tx: PoolClient) => Promise<unknown>,
    ) {
      return app
        .get(TransactionRunner)
        .run({ ...context, requestId: randomUUID() }, work);
    }

    async function accept(accountId: string) {
      const id = randomUUID();
      await run({ tipo: 'SISTEMA' }, async (tx) => {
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

    /** Lives and gems of a player; `reserve` opens an in-progress attempt. */
    async function prepare(
      accountId: string,
      {
        gems,
        lives,
        reserve = false,
      }: { gems: number; lives: number; reserve?: boolean },
    ) {
      await asMaintenance(
        "DELETE FROM criterika.intentos_nivel WHERE jugador_id=$1 AND estado='EN_CURSO'",
        [accountId],
      );
      await asMaintenance(
        `UPDATE criterika.estados_jugador SET gemas_saldo=$2::bigint,vidas_totales=$3::int,
         proxima_regeneracion_en=CASE WHEN $3::int<5 THEN now()+interval '1 hour' END WHERE cuenta_id=$1`,
        [accountId, gems, lives],
      );
      if (reserve)
        await asMaintenance(
          `INSERT INTO criterika.intentos_nivel(id,jugador_id,nivel_id,revision_id,estado,zona_horaria,gemas_previstas,xp_prevista)
           VALUES(gen_random_uuid(),$1,$2,$3,'EN_CURSO','America/Mexico_City',150,100)`,
          [accountId, LEVEL, REVISION],
        );
    }

    /** What the purchase writes, read with the operator. */
    async function effects(accountId: string) {
      const { rows } = await operator.query<{
        gemas: number;
        vidas: number;
        recibos: number;
        movimientos: number;
        claves: number;
      }>(
        `SELECT e.gemas_saldo::int AS gemas,e.vidas_totales AS vidas,
         (SELECT count(*)::int FROM criterika.compras_vidas WHERE jugador_id=$1) AS recibos,
         (SELECT count(*)::int FROM criterika.movimientos_gemas WHERE jugador_id=$1 AND tipo='COMPRA_VIDAS') AS movimientos,
         (SELECT count(*)::int FROM criterika.controles_idempotencia WHERE cuenta_id=$1) AS claves
         FROM criterika.estados_jugador e WHERE e.cuenta_id=$1`,
        [accountId],
      );
      return rows[0];
    }

    /**
     * Each GET route has its own one-minute counter of 60 per address. The
     * suite counts them so the limit cases can check they still have room.
     */
    let packageGets = 0;
    let receiptGets = 0;
    const packages = (token: string) => {
      packageGets++;
      return request(app.getHttpServer())
        .get('/api/v1/shop/life-packages')
        .set('Authorization', `Bearer ${token}`);
    };
    /**
     * Every POST of the suite shares the address and the one-minute counter of
     * the purchase limit, so the 429 case knows how many came before it.
     */
    let posts = 0;
    const buy = (token: string, key: string | null, body: unknown) => {
      posts++;
      const call = request(app.getHttpServer())
        .post('/api/v1/me/life-purchases')
        .set('Authorization', `Bearer ${token}`);
      return (key ? call.set('Idempotency-Key', key) : call).send(
        body as object,
      );
    };
    const receipt = (token: string, id: string) => {
      receiptGets++;
      return request(app.getHttpServer())
        .get(`/api/v1/me/life-purchases/${id}`)
        .set('Authorization', `Bearer ${token}`);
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
      // Current documents that require acceptance, like 02_registro.sql.
      await operator.query(`BEGIN;
        INSERT INTO criterika.finalidades(codigo,descripcion_base,necesaria) VALUES ('cuenta','Finalidad ficticia de cuenta',true);
        INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion)
        VALUES ('${TERMS}','TERMINOS','tienda-1','Términos ficticios de pruebas.','CONTRACTUAL',true),
               ('${PRIVACY}','AVISO_PRIVACIDAD','tienda-1','Aviso ficticio de pruebas.','CONTRACTUAL',true);
        INSERT INTO criterika.documento_finalidades(documento_version_id,finalidad_codigo,descripcion_presentada)
        VALUES ('${PRIVACY}','cuenta','Finalidad ficticia presentada.');
        UPDATE criterika.versiones_documentos_legales SET sha256=sha256(convert_to(contenido_markdown,'UTF8')),
          publicada_en=now()-interval '1 day',es_vigente=true;
        COMMIT;`);
      await asMaintenance(
        'UPDATE criterika.cuentas SET correo_confirmado_en=transaction_timestamp()',
      );
      await asMaintenance(
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
         SELECT $1,'JUGADOR','sancion@example.invalid','sancion@example.invalid',contrasena_hash,'Con','Sanción','2000-01-01',now()
         FROM criterika.cuentas WHERE id=$2`,
        [SANCTIONED, PLAYER],
      );
      await asMaintenance(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES($1)',
        [SANCTIONED],
      );

      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      for (const id of [PLAYER, OTHER, SANCTIONED]) await accept(id);
      await run({ tipo: 'ADMINISTRADOR', actorId: ADMIN }, (tx) =>
        tx.query(
          `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
           VALUES($1,$2,'TEMPORAL','Motivo privado ficticio',$3,now()-interval '1 hour',now()+interval '1 day')`,
          [randomUUID(), SANCTIONED, ADMIN],
        ),
      );
      tokens = {
        player: (await issue(PLAYER)).accessToken,
        other: (await issue(OTHER)).accessToken,
        pending: (await issue(PENDING)).accessToken,
        sanctioned: (await issue(SANCTIONED)).accessToken,
      };
    });

    afterAll(async () => {
      await app?.close();
      await operator?.end();
    });

    it('GET /shop/life-packages lista precios del contrato, disponibilidad y economía', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });

      const r = await packages(tokens.player).expect(200);

      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.body.paquetes).toEqual([
        {
          id: 'VIDA_1',
          vidas: 1,
          costoGemas: 100,
          disponible: true,
          motivosBloqueo: [],
        },
        {
          id: 'VIDAS_3',
          vidas: 3,
          costoGemas: 150,
          disponible: true,
          motivosBloqueo: [],
        },
        {
          id: 'VIDAS_5',
          vidas: 5,
          costoGemas: 250,
          disponible: false,
          motivosBloqueo: ['LIMITE_VIDAS'],
        },
      ]);
      expect(r.body.economia).toMatchObject({
        gemas: 450,
        vidas: { totales: 1, disponibles: 1, reservadas: 0, maximo: 5 },
      });
    });

    it('GET /shop/life-packages con If-None-Match: * responde 200 con la vista completa', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const plain = await packages(tokens.player).expect(200);

      const r = await packages(tokens.player)
        .set('If-None-Match', '*')
        .expect(200);

      expect(r.headers['content-type']).toMatch(/^application\/json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.headers.etag).toBeUndefined();
      expect(r.body.paquetes).toEqual(plain.body.paquetes);
      expect(r.body.economia).toMatchObject({ gemas: 450 });
    });

    it('compra, cobra una vez y deja un recibo histórico del titular', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const before = await effects(PLAYER);
      const key = randomUUID();

      const r = await buy(tokens.player, key, { paqueteId: 'VIDAS_3' }).expect(
        201,
      );

      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.body).toMatchObject({
        id: expect.stringMatching(UUID),
        paqueteId: 'VIDAS_3',
        vidasAgregadas: 3,
        gemasGastadas: 150,
        economia: {
          gemas: 300,
          vidas: { totales: 4, disponibles: 4, reservadas: 0, maximo: 5 },
        },
      });
      expect(r.body.economia.calculadaEn).toBe(r.body.creadaEn);
      expect(await effects(PLAYER)).toEqual({
        gemas: 300,
        vidas: 4,
        recibos: before.recibos + 1,
        movimientos: before.movimientos + 1,
        claves: before.claves + 1,
      });
      const { rows } = await operator.query(
        'SELECT cantidad::int,saldo_posterior::int AS saldo FROM criterika.movimientos_gemas WHERE compra_vidas_id=$1',
        [r.body.id],
      );
      expect(rows).toEqual([{ cantidad: -150, saldo: 300 }]);

      // The receipt keeps the economy confirmed at purchase time.
      await prepare(PLAYER, { gems: 999, lives: 2 });
      const stored = await receipt(tokens.player, r.body.id).expect(200);
      expect(stored.headers['cache-control']).toBe('no-store');
      expect(stored.body).toEqual(r.body);

      // A conditional request still gets the whole confirmed receipt.
      const conditional = await receipt(tokens.player, r.body.id)
        .set('If-None-Match', '*')
        .expect(200);
      expect(conditional.headers['content-type']).toMatch(/^application\/json/);
      expect(conditional.headers['cache-control']).toBe('no-store');
      expect(conditional.headers['x-request-id']).toMatch(UUID);
      expect(conditional.headers.etag).toBeUndefined();
      expect(conditional.body).toEqual(r.body);

      // Replay with the same key: the same answer and no new charge.
      const replay = await buy(tokens.player, key, {
        paqueteId: 'VIDAS_3',
      }).expect(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      expect(await effects(PLAYER)).toMatchObject({
        gemas: 999,
        recibos: before.recibos + 1,
        movimientos: before.movimientos + 1,
      });

      // Same key, other body.
      const reused = await buy(tokens.player, key, {
        paqueteId: 'VIDA_1',
      }).expect(409);
      expect(reused.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('una clave vencida no repite ni crea la compra', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const key = randomUUID();
      await buy(tokens.player, key, { paqueteId: 'VIDA_1' }).expect(201);
      await asMaintenance(
        "UPDATE criterika.controles_idempotencia SET creado_en=now()-interval '25 hours',expira_en=now()-interval '1 hour' WHERE clave=$1",
        [key],
      );
      const before = await effects(PLAYER);

      const r = await buy(tokens.player, key, { paqueteId: 'VIDA_1' }).expect(
        409,
      );

      expect(r.body).toMatchObject({ code: 'STATE_CONFLICT' });
      expect(await effects(PLAYER)).toEqual(before);
    });

    it('sin Idempotency-Key responde 400 sin efectos', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const before = await effects(PLAYER);

      const r = await buy(tokens.player, null, { paqueteId: 'VIDA_1' }).expect(
        400,
      );

      expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
      expect(await effects(PLAYER)).toEqual(before);
    });

    it('saldo insuficiente responde 409 sin cobro ni entrega', async () => {
      await prepare(PLAYER, { gems: 50, lives: 1 });
      const before = await effects(PLAYER);

      const r = await buy(tokens.player, randomUUID(), {
        paqueteId: 'VIDA_1',
      }).expect(409);

      expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(r.body).toMatchObject({
        code: 'INSUFFICIENT_GEMS',
        requestId: r.headers['x-request-id'],
      });
      expect(await effects(PLAYER)).toEqual(before);
    });

    it('la vida reservada cuenta para el límite: 409 LIFE_CAP_EXCEEDED sin entrega parcial', async () => {
      // Three total lives, one reserved: two available plus three would look
      // like five, but the total would be six.
      await prepare(PLAYER, { gems: 999, lives: 3, reserve: true });
      const before = await effects(PLAYER);

      const listed = await packages(tokens.player).expect(200);
      expect(listed.body.economia.vidas).toMatchObject({
        totales: 3,
        disponibles: 2,
        reservadas: 1,
      });
      expect(listed.body.paquetes[1]).toMatchObject({
        id: 'VIDAS_3',
        disponible: false,
        motivosBloqueo: ['LIMITE_VIDAS'],
      });

      const r = await buy(tokens.player, randomUUID(), {
        paqueteId: 'VIDAS_3',
      }).expect(409);

      expect(r.body).toMatchObject({ code: 'LIFE_CAP_EXCEEDED' });
      expect(await effects(PLAYER)).toEqual(before);
      await prepare(PLAYER, { gems: 999, lives: 3 });
    });

    it('con límite de vidas y saldo insuficientes a la vez responde LIFE_CAP_EXCEEDED', async () => {
      // Decision 7: the life cap keeps priority over the balance.
      await prepare(PLAYER, { gems: 0, lives: 1 });
      const before = await effects(PLAYER);

      const listed = await packages(tokens.player).expect(200);
      expect(listed.body.paquetes[2]).toMatchObject({
        id: 'VIDAS_5',
        motivosBloqueo: ['SALDO_INSUFICIENTE', 'LIMITE_VIDAS'],
      });
      const r = await buy(tokens.player, randomUUID(), {
        paqueteId: 'VIDAS_5',
      }).expect(409);

      expect(r.body).toMatchObject({ code: 'LIFE_CAP_EXCEEDED' });
      expect(await effects(PLAYER)).toEqual(before);
    });

    it('una cuenta sancionada no compra y la tienda lo indica', async () => {
      await prepare(SANCTIONED, { gems: 999, lives: 1 });
      const before = await effects(SANCTIONED);

      const listed = await packages(tokens.sanctioned).expect(200);
      expect(
        listed.body.paquetes.map(
          (p: { motivosBloqueo: string[] }) => p.motivosBloqueo,
        ),
      ).toEqual([['SANCION'], ['SANCION'], ['LIMITE_VIDAS', 'SANCION']]);
      const r = await buy(tokens.sanctioned, randomUUID(), {
        paqueteId: 'VIDA_1',
      }).expect(403);

      expect(r.body).toMatchObject({ code: 'ACCOUNT_RESTRICTED' });
      expect(await effects(SANCTIONED)).toEqual(before);
    });

    it('una aceptación legal pendiente bloquea la compra', async () => {
      await prepare(PENDING, { gems: 999, lives: 1 });
      const before = await effects(PENDING);

      const listed = await packages(tokens.pending).expect(200);
      expect(listed.body.paquetes[0].motivosBloqueo).toEqual([
        'ACEPTACION_REQUERIDA',
      ]);
      const r = await buy(tokens.pending, randomUUID(), {
        paqueteId: 'VIDA_1',
      }).expect(403);

      expect(r.body).toMatchObject({ code: 'ACCEPTANCE_REQUIRED' });
      expect(await effects(PENDING)).toEqual(before);
    });

    it('dos compras simultáneas con claves distintas no cobran dos veces', async () => {
      await prepare(PLAYER, { gems: 250, lives: 1 });
      const before = await effects(PLAYER);

      const results = await Promise.all([
        buy(tokens.player, randomUUID(), { paqueteId: 'VIDAS_3' }),
        buy(tokens.player, randomUUID(), { paqueteId: 'VIDAS_3' }),
      ]);

      expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
        201, 409,
      ]);
      expect(['INSUFFICIENT_GEMS', 'LIFE_CAP_EXCEEDED']).toContain(
        results.find((r) => r.status === 409)!.body.code,
      );
      expect(await effects(PLAYER)).toEqual({
        gemas: 100,
        vidas: 4,
        recibos: before.recibos + 1,
        movimientos: before.movimientos + 1,
        claves: before.claves + 1,
      });
    });

    it('dos solicitudes simultáneas con la misma clave compran una sola vez', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const before = await effects(PLAYER);
      const key = randomUUID();

      const results = await Promise.all([
        buy(tokens.player, key, { paqueteId: 'VIDA_1' }),
        buy(tokens.player, key, { paqueteId: 'VIDA_1' }),
      ]);

      expect(results.map((r) => r.status)).toEqual([201, 201]);
      expect(
        results.map((r) => r.headers['idempotency-replayed']).sort(),
      ).toEqual(['false', 'true']);
      expect(results[0].body).toEqual(results[1].body);
      expect(await effects(PLAYER)).toEqual({
        gemas: 350,
        vidas: 2,
        recibos: before.recibos + 1,
        movimientos: before.movimientos + 1,
        claves: before.claves + 1,
      });
    });

    it('un fallo después del cobro revierte recibo, saldo, vidas, movimiento y clave', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const before = await effects(PLAYER);
      const key = randomUUID();
      // Fails the ledger write, after the receipt and the balance update.
      await operator.query(`BEGIN; SET LOCAL ROLE criterika_owner;
        CREATE FUNCTION criterika.prueba_falla_compra() RETURNS trigger LANGUAGE plpgsql AS
          $$BEGIN RAISE EXCEPTION 'fallo provocado por la prueba'; END$$;
        CREATE TRIGGER prueba_falla_compra BEFORE INSERT ON criterika.movimientos_gemas
          FOR EACH ROW WHEN (NEW.tipo='COMPRA_VIDAS') EXECUTE FUNCTION criterika.prueba_falla_compra();
        COMMIT;`);
      try {
        const r = await buy(tokens.player, key, {
          paqueteId: 'VIDAS_3',
        }).expect(500);
        expect(r.body).toMatchObject({ code: 'INTERNAL_ERROR' });
        expect(JSON.stringify(r.body)).not.toContain('fallo provocado');
      } finally {
        await operator.query(`BEGIN; SET LOCAL ROLE criterika_owner;
          DROP TRIGGER prueba_falla_compra ON criterika.movimientos_gemas;
          DROP FUNCTION criterika.prueba_falla_compra();
          COMMIT;`);
      }
      expect(await effects(PLAYER)).toEqual(before);

      // The key was not kept, so the same intention can complete now.
      const retry = await buy(tokens.player, key, {
        paqueteId: 'VIDAS_3',
      }).expect(201);
      expect(retry.headers['idempotency-replayed']).toBe('false');
    });

    it('el recibo de otro jugador o inexistente responde 404', async () => {
      await prepare(PLAYER, { gems: 450, lives: 1 });
      const own = await buy(tokens.player, randomUUID(), {
        paqueteId: 'VIDA_1',
      }).expect(201);

      const foreign = await receipt(tokens.other, own.body.id).expect(404);
      expect(foreign.body).toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
      expect(JSON.stringify(foreign.body)).not.toContain(PLAYER);
      await receipt(tokens.other, randomUUID()).expect(404);
    });

    it('un id de recibo mal formado responde 400 INVALID_REQUEST', async () => {
      // Decision 8: malformed is 400; a valid foreign or missing UUID is 404.
      for (const id of ['no-es-uuid', '123', `${randomUUID()}x`]) {
        const r = await receipt(tokens.player, id).expect(400);
        expect(r.body).toMatchObject({
          code: 'INVALID_REQUEST',
          requestId: r.headers['x-request-id'],
        });
      }
    });

    it('la compra admite 20 POST por dirección en un minuto y limita el siguiente', async () => {
      // Decision 1. The earlier cases of this suite already used part of it.
      expect(posts).toBeLessThan(20);
      while (posts < 20)
        expect((await buy('no-es-un-token', null, {})).status).toBe(401);

      const limited = await buy('no-es-un-token', randomUUID(), {
        paqueteId: 'VIDA_1',
      }).expect(429);

      expect(posts).toBe(21);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(limited.body).toMatchObject({ code: 'RATE_LIMITED' });
      // GET routes keep their own counters, still below their 60.
      expect(packageGets).toBeLessThan(60);
      expect(receiptGets).toBeLessThan(60);
      await packages('no-es-un-token').expect(401);
      await receipt('no-es-un-token', randomUUID()).expect(401);
    });

    it('el límite por dirección responde 429 antes de verificar el token', async () => {
      // The earlier GETs used part of the 60, so 70 more always reach the 61st.
      expect(packageGets).toBeLessThan(60);
      let limited: request.Response | undefined;
      for (let n = 0; n < 70 && !limited; n++) {
        const r = await packages('no-es-un-token');
        if (r.status === 429) limited = r;
        else expect(r.status).toBe(401);
      }
      expect(limited).toBeDefined();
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
