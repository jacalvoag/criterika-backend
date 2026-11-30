import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_MODERATION_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const MOTIVO = 'Motivo suficiente de la prueba.';
const KEY = () => randomUUID();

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
  'moderación administrativa con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const api = '/api/v1/admin';
    type Call = {
      key?: string;
      body?: object;
      token?: string;
      match?: string;
    };
    const get = (path: string, token = adminToken) =>
      request(app.getHttpServer())
        .get(api + path)
        .set('Authorization', `Bearer ${token}`);
    const post = (path: string, o: Call = {}) => {
      const r = request(app.getHttpServer())
        .post(api + path)
        .set('Authorization', `Bearer ${o.token ?? adminToken}`)
        .set('Idempotency-Key', o.key ?? KEY());
      if (o.match) r.set('If-Match', o.match);
      return r.send(o.body ?? {});
    };
    const one = async (sql: string, params: unknown[] = []) =>
      (await operator.query(sql, params)).rows[0] as Record<string, any>;
    const count = async (sql: string, params: unknown[] = []) =>
      (await one(sql, params)).n as number;
    const audits = () =>
      count('SELECT count(*)::int AS n FROM criterika.eventos_auditoria');
    const keys = () =>
      count('SELECT count(*)::int AS n FROM criterika.controles_idempotencia');
    const ledger = () =>
      count('SELECT count(*)::int AS n FROM criterika.movimientos_gemas');
    const state = async (playerId = PLAYER) =>
      one(
        `SELECT gemas_saldo::int AS gemas,xp_total::int AS xp,vidas_totales AS vidas,proxima_regeneracion_en AS reloj
         FROM criterika.estados_jugador WHERE cuenta_id=$1`,
        [playerId],
      );
    const seed = async (sql: string) => {
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios.')",
        );
        await client.query('SET LOCAL session_replication_role=replica');
        await client.query(sql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    const reset = () =>
      seed(`DELETE FROM criterika.movimientos_gemas; DELETE FROM criterika.correcciones_administrativas;
        DELETE FROM criterika.terminos_desbloqueados; DELETE FROM criterika.cartas_obtenidas;
        DELETE FROM criterika.aprobaciones_nivel; DELETE FROM criterika.intentos_nivel;
        DELETE FROM criterika.revisiones_nivel; DELETE FROM criterika.niveles; DELETE FROM criterika.unidades;
        DELETE FROM criterika.sanciones; DELETE FROM criterika.casos_revision;
        DELETE FROM criterika.solicitudes_privacidad; DELETE FROM criterika.controles_idempotencia;
        DELETE FROM criterika.auditoria_sujetos; DELETE FROM criterika.eventos_auditoria;
        DELETE FROM criterika.estados_jugador WHERE cuenta_id<>'${PLAYER}';
        DELETE FROM criterika.cuentas WHERE rol='JUGADOR' AND id<>'${PLAYER}';
        UPDATE criterika.estados_jugador SET gemas_saldo=100,xp_total=50,vidas_totales=5,proxima_regeneracion_en=NULL
         WHERE cuenta_id='${PLAYER}'`);
    const seedPlayer = (n: number, nombre: string) =>
      seed(`INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
            VALUES ('${id(n)}','JUGADOR','j${n}@example.invalid','j${n}@example.invalid','$argon2id$ficticio','${nombre}','Apellido','2000-01-01',now());
            INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ('${id(n)}')`);
    const seedAttempt = (
      n: number,
      o: { player?: string; estado?: string; level?: number } = {},
    ) => {
      const level = o.level ?? 0x300;
      const estado = o.estado ?? 'APROBADO';
      return seed(`INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) SELECT '${id(level - 1)}','U','D',1,'BORRADOR' WHERE NOT EXISTS (SELECT 1 FROM criterika.unidades WHERE id='${id(level - 1)}');
        INSERT INTO criterika.niveles(id,unidad_id,orden,tipo,nombre_borrador) SELECT '${id(level)}','${id(level - 1)}',1,'NORMAL','N' WHERE NOT EXISTS (SELECT 1 FROM criterika.niveles WHERE id='${id(level)}');
        INSERT INTO criterika.revisiones_nivel(id,nivel_id,numero,nombre_publicado) SELECT '${id(level + 1)}','${id(level)}',1,'N' WHERE NOT EXISTS (SELECT 1 FROM criterika.revisiones_nivel WHERE id='${id(level + 1)}');
        INSERT INTO criterika.intentos_nivel(id,jugador_id,nivel_id,revision_id,estado,motivo_finalizacion,finalizado_en,zona_horaria,gemas_previstas,xp_prevista)
        VALUES ('${id(n)}','${o.player ?? PLAYER}','${id(level)}','${id(level + 1)}','${estado}',
          ${estado === 'EN_CURSO' ? 'NULL' : "'TODAS_SUPERADAS'"},${estado === 'EN_CURSO' ? 'NULL' : 'now()'},'Etc/UTC',150,100)`);
    };
    const confirmIdentity = (session = adminSession, at = 'now()') =>
      operator.query(
        `UPDATE criterika.sesiones SET identidad_confirmada_en=${at} WHERE id=$1`,
        [session],
      );
    const issueAdmin = () =>
      app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
    const blockedCount = async () =>
      Number(
        (
          await operator.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_stat_activity
             WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`,
          )
        ).rows[0].n,
      );
    const waitUntilBlocked = async (atLeast = 1) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if ((await blockedCount()) >= atLeast) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('La operación nunca quedó esperando un bloqueo.');
    };
    const holder = async (sql: string, params: unknown[]) => {
      const client = await operator.connect();
      await client.query('BEGIN');
      await client.query(sql, params);
      return {
        client,
        release: async (commit = true) => {
          try {
            await client.query(commit ? 'COMMIT' : 'ROLLBACK');
          } finally {
            client.release();
          }
        },
      };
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
      vi.stubEnv('PRIVACY_RESPONSIBLE_NAME', 'Responsable ficticio');
      vi.stubEnv('PRIVACY_CONTACT_EMAIL', 'ficticio@example.invalid');
      vi.stubEnv('PRIVACY_POSTAL_ADDRESS', 'Domicilio ficticio');
      operator = new Pool({ connectionString: localOperatorUrl(), max: 6 });
      const { rows: tables } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (tables.length !== 54)
        throw new Error('Preparar la base desechable con migración 0001.');
      const migrated = await operator.query(
        "SELECT 1 FROM control_sql.migraciones WHERE version='0011'",
      );
      if (!migrated.rowCount)
        throw new Error('La prueba requiere la migración 0011 aplicada.');
      await operator.query(
        'TRUNCATE ' +
          tables
            .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
            .join(',') +
          ' CASCADE',
      );
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ),
      );
      await operator.query(
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
         VALUES ($1,'JUGADOR','ana.prueba@example.invalid','ana.prueba@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(REGISTRATION_RATE_LIMITER)
        .useValue({ check: async () => ({ allowed: true as const }) })
        .compile();
      app = module.createNestApplication();
      await app.init();
      const session = await issueAdmin();
      adminToken = session.accessToken;
      adminSession = session.sessionId;
      playerToken = (
        await app
          .get(TransactionRunner)
          .run(
            { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
            (tx) =>
              app
                .get(RegistrationPlayerSessionsService)
                .issueForNewPlayer(tx, PLAYER, new Date()),
          )
      ).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    beforeEach(async () => {
      await reset();
      await confirmIdentity();
    });

    const P2 = id(0x21);
    const SANCTION = id(0x500);
    const sanctions = (player = PLAYER) =>
      operator
        .query(
          'SELECT * FROM criterika.sanciones WHERE jugador_id=$1 ORDER BY inicio,id',
          [player],
        )
        .then((r) => r.rows as Record<string, any>[]);
    const sanctionCount = () =>
      count('SELECT count(*)::int AS n FROM criterika.sanciones');
    const attemptOf = (n: number) =>
      one(
        'SELECT estado,motivo_finalizacion AS motivo FROM criterika.intentos_nivel WHERE id=$1',
        [id(n)],
      );
    const approvals = () =>
      count('SELECT count(*)::int AS n FROM criterika.aprobaciones_nivel');
    const seedSanction = (
      n: number,
      o: {
        player?: string;
        tipo?: 'TEMPORAL' | 'BLOQUEO';
        startedDaysAgo?: number;
        endsInDays?: number;
        liftedAgoDays?: number;
      } = {},
    ) => {
      const tipo = o.tipo ?? 'TEMPORAL';
      const started = o.startedDaysAgo ?? 1;
      return seed(`INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en,levantada_en)
        VALUES ('${id(n)}','${o.player ?? PLAYER}','${tipo}','Motivo ficticio','${ADMIN}',
          now()-interval '${started} days',
          ${tipo === 'TEMPORAL' ? `now()+interval '${o.endsInDays ?? 3} days'` : 'NULL'},
          ${o.liftedAgoDays === undefined ? 'NULL' : `now()-interval '${o.liftedAgoDays} days'`})`);
    };
    const seedCase = (
      n: number,
      o: {
        player?: string | null;
        estado?: 'PENDIENTE' | 'RESUELTO';
        ago?: number;
      } = {},
    ) => {
      const player = o.player === undefined ? PLAYER : o.player;
      const resolved = o.estado === 'RESUELTO';
      return seed(`INSERT INTO criterika.casos_revision(id,jugador_id,tipo,estado,descripcion,detectado_en,resultado,motivo_resolucion,resuelto_en)
        VALUES ('${id(n)}',${player ? `'${player}'` : 'NULL'},'OTRO','${o.estado ?? 'PENDIENTE'}','Descripción ficticia',
          now()-interval '${o.ago ?? 1} hours',${resolved ? "'DESCARTADO'" : 'NULL'},${resolved ? "'Motivo ficticio'" : 'NULL'},${resolved ? 'now()' : 'NULL'})`);
    };
    const seedCorrection = (n: number, caseId: number, player = PLAYER) =>
      seed(`INSERT INTO criterika.correcciones_administrativas(id,jugador_id,tipo,cantidad,caso_revision_id,motivo)
        VALUES ('${id(n)}','${player}','VIDAS',1,'${id(caseId)}','Motivo ficticio')`);
    const failAudit = async <T>(run: () => Promise<T>): Promise<T> => {
      await operator.query(`
        CREATE OR REPLACE FUNCTION criterika.prueba_falla_auditoria() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo de prueba' USING ERRCODE='XX000'; END $$;
        CREATE TRIGGER prueba_falla_auditoria BEFORE INSERT ON criterika.eventos_auditoria
          FOR EACH ROW EXECUTE FUNCTION criterika.prueba_falla_auditoria();`);
      try {
        return await run();
      } finally {
        await operator.query(
          `DROP TRIGGER prueba_falla_auditoria ON criterika.eventos_auditoria;
           DROP FUNCTION criterika.prueba_falla_auditoria();`,
        );
      }
    };
    const create = (o: Call & { player?: string } = {}) =>
      post(`/players/${o.player ?? PLAYER}/sanctions`, {
        ...o,
        body: o.body ?? { tipo: 'BLOQUEO', motivo: MOTIVO },
      });
    const revoke = (
      sanctionId: string,
      match: string | undefined,
      o: Call = {},
    ) =>
      post(`/sanctions/${sanctionId}/revocations`, {
        ...o,
        ...(match ? { match } : {}),
        body: o.body ?? { motivo: MOTIVO },
      });
    const resolve = (
      caseId: string,
      match: string | undefined,
      body: object,
      o: Call = {},
    ) =>
      post(`/review-cases/${caseId}/resolutions`, {
        ...o,
        ...(match ? { match } : {}),
        body,
      });
    const nothing = async () => [
      await audits(),
      await keys(),
      await sanctionCount(),
      await approvals(),
      await ledger(),
    ];

    it('una sesión de jugador no es administrativa: 401 con Bearer en las siete operaciones y sin efectos', async () => {
      await seedSanction(0x500);
      await seedCase(0x600);
      const before = await nothing();
      for (const path of [
        `/players/${PLAYER}/sanctions`,
        `/sanctions/${SANCTION}`,
        '/review-cases',
        `/review-cases/${id(0x600)}`,
      ]) {
        const r = await get(path, playerToken);
        expect([r.status, r.headers['www-authenticate']], path).toEqual([
          401,
          'Bearer',
        ]);
      }
      for (const [path, body] of [
        [`/players/${PLAYER}/sanctions`, { tipo: 'BLOQUEO', motivo: MOTIVO }],
        [`/sanctions/${SANCTION}/revocations`, { motivo: MOTIVO }],
        [
          `/review-cases/${id(0x600)}/resolutions`,
          { resultado: 'DESCARTADO', motivo: MOTIVO, correccionesIds: [] },
        ],
      ] as const)
        expect(
          (await post(path, { token: playerToken, body, match: '"v1"' }))
            .status,
          path,
        ).toBe(401);
      expect(await nothing()).toEqual(before);
    });

    describe('consulta de sanciones', () => {
      it('historial del más nuevo al más antiguo, vigencia calculada y paginado con cursor atado al jugador', async () => {
        await seedPlayer(0x21, 'Beto');
        await seedSanction(0x501, { startedDaysAgo: 10, endsInDays: -7 });
        await seedSanction(0x502, { tipo: 'BLOQUEO', startedDaysAgo: 5 });
        await seedSanction(0x503, { startedDaysAgo: 2, endsInDays: 1 });
        await seedSanction(0x504, { player: P2, startedDaysAgo: 1 });
        const page = await get(`/players/${PLAYER}/sanctions?limit=2`).expect(
          200,
        );
        expect(page.headers['cache-control']).toBe('no-store');
        expect(page.body.items.map((i: any) => [i.id, i.vigente])).toEqual([
          [id(0x503), true],
          [id(0x502), true],
        ]);
        const next = await get(
          `/players/${PLAYER}/sanctions?limit=2&cursor=${page.body.nextCursor}`,
        ).expect(200);
        expect(next.body.items.map((i: any) => [i.id, i.vigente])).toEqual([
          [id(0x501), false],
        ]);
        expect(next.body.nextCursor).toBeNull();
        const foreign = await get(
          `/players/${P2}/sanctions?limit=2&cursor=${page.body.nextCursor}`,
        );
        expect([foreign.status, foreign.body.code]).toEqual([
          400,
          'INVALID_CURSOR',
        ]);
        expect(Object.keys(page.body.items[0]).sort()).toEqual([
          'administradorId',
          'id',
          'inicio',
          'jugadorId',
          'levantadaEn',
          'motivo',
          'tipo',
          'venceEn',
          'version',
          'vigente',
        ]);
      });

      it('una sanción levantada no está vigente; jugador inexistente y cuenta administrativa dan 404', async () => {
        await seedSanction(0x501, {
          tipo: 'BLOQUEO',
          startedDaysAgo: 3,
          liftedAgoDays: 1,
        });
        const r = await get(`/players/${PLAYER}/sanctions`).expect(200);
        expect(r.body.items[0]).toMatchObject({ vigente: false });
        for (const target of [randomUUID(), ADMIN])
          expect((await get(`/players/${target}/sanctions`)).status).toBe(404);
        expect((await get('/players/no-es-uuid/sanctions')).status).toBe(400);
        expect((await get(`/players/${PLAYER}/sanctions?limit=0`)).status).toBe(
          422,
        );
        expect((await get(`/players/${PLAYER}/sanctions?otro=1`)).status).toBe(
          400,
        );
      });

      it('el detalle devuelve ETag fuerte de la versión; inexistente 404', async () => {
        await seedSanction(0x500, { tipo: 'BLOQUEO' });
        const r = await get(`/sanctions/${SANCTION}`).expect(200);
        expect(r.headers['etag']).toBe('"v1"');
        expect(r.body).toMatchObject({
          id: SANCTION,
          tipo: 'BLOQUEO',
          vigente: true,
          venceEn: null,
          version: 1,
        });
        expect((await get(`/sanctions/${randomUUID()}`)).status).toBe(404);
        expect((await get('/sanctions/xx')).status).toBe(400);
      });
    });

    describe('crear sanción', () => {
      it.each([1, 3, 7])(
        'temporal de %i día(s): vence exactamente después de esa duración UTC y deja evidencia',
        async (days) => {
          const r = await create({
            body: { tipo: 'TEMPORAL', duracionDias: days, motivo: MOTIVO },
          });
          expect(r.status, JSON.stringify(r.body)).toBe(201);
          expect(r.headers['etag']).toBe('"v1"');
          expect(r.headers['idempotency-replayed']).toBe('false');
          expect(r.body).toMatchObject({
            tipo: 'TEMPORAL',
            jugadorId: PLAYER,
            administradorId: ADMIN,
            vigente: true,
            levantadaEn: null,
            version: 1,
          });
          expect(r.body.inicio).toMatch(/Z$/);
          expect(Date.parse(r.body.venceEn) - Date.parse(r.body.inicio)).toBe(
            days * 86_400_000,
          );
          expect(
            await count(
              'SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE recurso_id=$1 AND motivo=$2',
              [r.body.id, MOTIVO],
            ),
          ).toBeGreaterThan(0);
          const detail = await get(`/players/${PLAYER}`);
          expect(detail.body.jugador.estado).toBe('SUSPENDIDA');
        },
      );

      it('el bloqueo no vence y bloquea la cuenta; varias sanciones coexisten', async () => {
        const first = await create({
          body: { tipo: 'TEMPORAL', duracionDias: 1, motivo: MOTIVO },
        }).expect(201);
        const block = await create().expect(201);
        expect(block.body).toMatchObject({
          tipo: 'BLOQUEO',
          venceEn: null,
          vigente: true,
        });
        expect(await sanctionCount()).toBe(2);
        expect(first.body.id).not.toBe(block.body.id);
        expect((await get(`/players/${PLAYER}`)).body.jugador.estado).toBe(
          'BLOQUEADA',
        );
      });

      it('entradas inválidas: forma 400, reglas 422; autor en el cuerpo no se acepta; sin efectos', async () => {
        const before = await nothing();
        const cases: [object, number][] = [
          [{ tipo: 'TEMPORAL', motivo: MOTIVO }, 400],
          [{ tipo: 'TEMPORAL', duracionDias: '3', motivo: MOTIVO }, 400],
          [{ tipo: 'BLOQUEO', duracionDias: 3, motivo: MOTIVO }, 400],
          [{ tipo: 'OTRO', motivo: MOTIVO }, 400],
          [{ tipo: 'BLOQUEO', motivo: MOTIVO, administradorId: ADMIN }, 400],
          [{ motivo: MOTIVO }, 400],
          [{ tipo: 'TEMPORAL', duracionDias: 2, motivo: MOTIVO }, 422],
          [{ tipo: 'TEMPORAL', duracionDias: 0, motivo: MOTIVO }, 422],
          [{ tipo: 'BLOQUEO', motivo: 'corto' }, 422],
          [{ tipo: 'BLOQUEO', motivo: 'x'.repeat(501) }, 422],
        ];
        for (const [body, status] of cases)
          expect((await create({ body })).status, JSON.stringify(body)).toBe(
            status,
          );
        expect((await create().set('Idempotency-Key', 'no-uuid')).status).toBe(
          400,
        );
        expect(await nothing()).toEqual(before);
      });

      it('jugador inexistente y cuenta administrativa: 404 igual y sin efectos', async () => {
        const before = await nothing();
        for (const target of [randomUUID(), ADMIN]) {
          const r = await create({ player: target });
          expect([r.status, r.body.code]).toEqual([404, 'RESOURCE_NOT_FOUND']);
        }
        expect(await nothing()).toEqual(before);
      });

      it('sin confirmación de identidad reciente: 403 y sin efectos', async () => {
        await confirmIdentity(adminSession, "now()-interval '6 minutes'");
        const before = await nothing();
        const r = await create();
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(await nothing()).toEqual(before);
      });

      it('repetición con la misma clave devuelve el resultado original; otro cuerpo con la misma clave es conflicto', async () => {
        const key = KEY();
        const first = await create({ key }).expect(201);
        const replay = await create({ key });
        expect([
          replay.status,
          replay.headers['idempotency-replayed'],
          replay.headers['etag'],
        ]).toEqual([201, 'true', '"v1"']);
        expect(replay.body).toEqual(first.body);
        expect(await sanctionCount()).toBe(1);
        const other = await create({
          key,
          body: { tipo: 'TEMPORAL', duracionDias: 7, motivo: MOTIVO },
        });
        expect([other.status, other.body.code]).toEqual([
          409,
          'IDEMPOTENCY_KEY_REUSED',
        ]);
        expect(await sanctionCount()).toBe(1);
      });

      it('dos creaciones simultáneas con la misma clave dejan una sola sanción', async () => {
        const key = KEY();
        const results = await Promise.all([create({ key }), create({ key })]);
        expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual(
          expect.arrayContaining([201]),
        );
        expect(await sanctionCount()).toBe(1);
      });
    });

    describe('sanción y partida en curso', () => {
      it('cancela el intento EN_CURSO en la misma operación: sin consumo de vida, sin aprobación ni recompensa', async () => {
        await seedAttempt(0x400, { estado: 'EN_CURSO' });
        const before = await state();
        const r = await create({
          body: { tipo: 'TEMPORAL', duracionDias: 3, motivo: MOTIVO },
        }).expect(201);
        expect(await attemptOf(0x400)).toEqual({
          estado: 'CANCELADO',
          motivo: 'SANCION',
        });
        expect(await state()).toEqual(before);
        expect([await approvals(), await ledger()]).toEqual([0, 0]);
        expect(r.body.vigente).toBe(true);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.intentos_nivel WHERE estado='EN_CURSO'",
          ),
        ).toBe(0);
      });

      it('sin partida en curso solo se crea la sanción y un intento ya terminado no cambia', async () => {
        await seedAttempt(0x400, { estado: 'APROBADO' });
        await seedAttempt(0x401, { estado: 'FALLIDO', level: 0x310 });
        await create().expect(201);
        expect(await attemptOf(0x400)).toEqual({
          estado: 'APROBADO',
          motivo: 'TODAS_SUPERADAS',
        });
        expect((await attemptOf(0x401)).estado).toBe('FALLIDO');
      });

      it('no toca la partida de otro jugador', async () => {
        await seedPlayer(0x21, 'Beto');
        await seedAttempt(0x400, { estado: 'EN_CURSO', player: P2 });
        await create().expect(201);
        expect((await attemptOf(0x400)).estado).toBe('EN_CURSO');
      });

      it('si la partida terminó antes (la sanción esperaba su bloqueo) el resultado no se retira', async () => {
        await seedAttempt(0x400, { estado: 'EN_CURSO' });
        const lock = await holder(
          'SELECT 1 FROM criterika.estados_jugador WHERE cuenta_id=$1 FOR UPDATE',
          [PLAYER],
        );
        let pending: Promise<request.Response> | undefined;
        try {
          pending = create().then((r) => r);
          await waitUntilBlocked();
          await lock.client.query(
            "UPDATE criterika.intentos_nivel SET estado='APROBADO',motivo_finalizacion='TODAS_SUPERADAS',finalizado_en=now() WHERE id=$1",
            [id(0x400)],
          );
          await lock.release();
        } finally {
          await lock.release(false).catch(() => undefined);
        }
        expect((await pending!).status).toBe(201);
        expect(await attemptOf(0x400)).toEqual({
          estado: 'APROBADO',
          motivo: 'TODAS_SUPERADAS',
        });
      });

      it('si la sanción se confirma primero, el intento ya no admite cerrarse como aprobado', async () => {
        await seedAttempt(0x400, { estado: 'EN_CURSO' });
        await create().expect(201);
        // The same guarded transition every game writer uses.
        const late = await operator.query(
          "UPDATE criterika.intentos_nivel SET estado='APROBADO' WHERE id=$1 AND estado='EN_CURSO'",
          [id(0x400)],
        );
        expect(late.rowCount).toBe(0);
        expect(await attemptOf(0x400)).toEqual({
          estado: 'CANCELADO',
          motivo: 'SANCION',
        });
      });

      it('si falla la auditoría no queda sanción, ni intento cancelado, ni vida cambiada, ni clave', async () => {
        await seedAttempt(0x400, { estado: 'EN_CURSO' });
        const before = await nothing();
        const state0 = await state();
        const r = await failAudit(() => create());
        expect(r.status).toBe(500);
        expect(await nothing()).toEqual(before);
        expect((await attemptOf(0x400)).estado).toBe('EN_CURSO');
        expect(await state()).toEqual(state0);
      });
    });

    describe('levantar sanción', () => {
      it('levanta solo esa sanción: versión 2, ETag nuevo, otra sanción y la partida cancelada no cambian', async () => {
        await seedAttempt(0x400, { estado: 'EN_CURSO' });
        const temp = await create({
          body: { tipo: 'TEMPORAL', duracionDias: 7, motivo: MOTIVO },
        }).expect(201);
        const block = await create().expect(201);
        const r = await revoke(temp.body.id, temp.headers['etag']);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.headers['etag']).toBe('"v2"');
        expect(r.body).toMatchObject({
          id: temp.body.id,
          vigente: false,
          version: 2,
        });
        expect(r.body.levantadaEn).toMatch(/Z$/);
        const other = await get(`/sanctions/${block.body.id}`);
        expect(other.body).toMatchObject({ vigente: true, version: 1 });
        expect(await attemptOf(0x400)).toEqual({
          estado: 'CANCELADO',
          motivo: 'SANCION',
        });
        expect((await get(`/players/${PLAYER}`)).body.jugador.estado).toBe(
          'BLOQUEADA',
        );
      });

      it('repetición con la clave original devuelve el replay; clave nueva sobre la ya levantada es conflicto', async () => {
        const created = await create().expect(201);
        const key = KEY();
        const first = await revoke(created.body.id, '"v1"', { key }).expect(
          200,
        );
        const replay = await revoke(created.body.id, '"v1"', { key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [200, 'true'],
        );
        expect(replay.body).toEqual(first.body);
        const before = await nothing();
        for (const match of ['"v1"', '"v2"']) {
          const again = await revoke(created.body.id, match);
          expect([again.status, again.body.code], match).toEqual([
            409,
            'STATE_CONFLICT',
          ]);
        }
        expect(await nothing()).toEqual(before);
        expect((await sanctions())[0].version).toBe('2');
      });

      it('vencida: 409 sin modificarla ni crear evidencia', async () => {
        await seedSanction(0x500, { startedDaysAgo: 8, endsInDays: -1 });
        const before = await nothing();
        const r = await revoke(SANCTION, '"v1"');
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(await nothing()).toEqual(before);
        expect((await sanctions())[0]).toMatchObject({
          levantada_en: null,
          version: '1',
        });
      });

      it('precondiciones: sin If-Match 428, versión antigua 412, inexistente 404, forma 400/422', async () => {
        await seedSanction(0x500, { tipo: 'BLOQUEO' });
        const before = await nothing();
        const cases: [string | undefined, string, object, number][] = [
          [undefined, SANCTION, { motivo: MOTIVO }, 428],
          ['"v9"', SANCTION, { motivo: MOTIVO }, 412],
          ['"v1"', randomUUID(), { motivo: MOTIVO }, 404],
          ['v1', SANCTION, { motivo: MOTIVO }, 400],
          ['"v1"', SANCTION, { motivo: MOTIVO, extra: 1 }, 400],
          ['"v1"', SANCTION, {}, 400],
          ['"v1"', SANCTION, { motivo: 'corto' }, 422],
        ];
        for (const [match, target, body, status] of cases)
          expect(
            (await revoke(target, match, { body })).status,
            JSON.stringify([match, body]),
          ).toBe(status);
        expect(await nothing()).toEqual(before);
      });

      it('sin identidad reciente: 403 y la sanción sigue vigente', async () => {
        await seedSanction(0x500, { tipo: 'BLOQUEO' });
        await confirmIdentity(adminSession, "now()-interval '6 minutes'");
        const r = await revoke(SANCTION, '"v1"');
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect((await sanctions())[0].levantada_en).toBeNull();
      });

      it('la ventana vence mientras espera el bloqueo de la sanción: 403 y nada confirmado', async () => {
        await seedSanction(0x500, { tipo: 'BLOQUEO' });
        await confirmIdentity(
          adminSession,
          "now()-interval '4 minutes 58 seconds'",
        );
        const before = await nothing();
        const lock = await holder(
          'SELECT id FROM criterika.sanciones WHERE id=$1 FOR UPDATE',
          [SANCTION],
        );
        let pending: Promise<request.Response> | undefined;
        try {
          pending = revoke(SANCTION, '"v1"').then((r) => r);
          await waitUntilBlocked();
          await new Promise((resolve) => setTimeout(resolve, 2500));
          await lock.release();
        } finally {
          await lock.release(false).catch(() => undefined);
        }
        const r = await pending!;
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(await nothing()).toEqual(before);
        expect((await sanctions())[0].levantada_en).toBeNull();
      }, 20000);

      it('dos levantamientos simultáneos con claves distintas: uno confirma y el otro es conflicto', async () => {
        await seedSanction(0x500, { tipo: 'BLOQUEO' });
        const results = await Promise.all([
          revoke(SANCTION, '"v1"'),
          revoke(SANCTION, '"v1"'),
        ]);
        expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
          200, 409,
        ]);
        expect((await sanctions())[0].version).toBe('2');
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE recurso_id=$1 AND accion='UPDATE'",
            [SANCTION],
          ),
        ).toBe(1);
      });

      it('si falla la auditoría la sanción sigue vigente y no queda clave', async () => {
        await seedSanction(0x500, { tipo: 'BLOQUEO' });
        const before = await nothing();
        const r = await failAudit(() => revoke(SANCTION, '"v1"'));
        expect(r.status).toBe(500);
        expect(await nothing()).toEqual(before);
        expect((await sanctions())[0]).toMatchObject({
          levantada_en: null,
          version: '1',
        });
      });
    });

    describe('casos de revisión', () => {
      it('lista con filtro de estado, del más reciente al más antiguo, con cursor atado al filtro', async () => {
        await seedCase(0x600, { ago: 3 });
        await seedCase(0x601, { ago: 2, estado: 'RESUELTO' });
        await seedCase(0x602, { ago: 1 });
        const all = await get('/review-cases?limit=2').expect(200);
        expect(all.body.items.map((i: any) => i.id)).toEqual([
          id(0x602),
          id(0x601),
        ]);
        expect(Object.keys(all.body.items[0]).sort()).toEqual([
          'descripcion',
          'detectadoEn',
          'estado',
          'id',
          'jugadorId',
          'resueltoEn',
          'tipo',
          'version',
        ]);
        const next = await get(
          `/review-cases?limit=2&cursor=${all.body.nextCursor}`,
        ).expect(200);
        expect(next.body.items.map((i: any) => i.id)).toEqual([id(0x600)]);
        const pending = await get('/review-cases?estado=PENDIENTE').expect(200);
        expect(pending.body.items.map((i: any) => i.id)).toEqual([
          id(0x602),
          id(0x600),
        ]);
        const wrong = await get(
          `/review-cases?estado=RESUELTO&cursor=${all.body.nextCursor}`,
        );
        expect([wrong.status, wrong.body.code]).toEqual([
          400,
          'INVALID_CURSOR',
        ]);
        expect((await get('/review-cases?estado=otro')).status).toBe(422);
        expect((await get('/review-cases?x=1')).status).toBe(400);
      });

      it('detalle con ETag; un caso sin jugador se muestra con jugadorId nulo; inexistente 404', async () => {
        await seedCase(0x600, { player: null });
        const r = await get(`/review-cases/${id(0x600)}`).expect(200);
        expect(r.headers['etag']).toBe('"v1"');
        expect(r.body).toMatchObject({
          jugadorId: null,
          estado: 'PENDIENTE',
          resueltoEn: null,
          version: 1,
        });
        expect((await get(`/review-cases/${randomUUID()}`)).status).toBe(404);
      });

      it('descartar no exige identidad reciente, no cambia saldos y deja el caso resuelto con versión 2', async () => {
        await seedCase(0x600);
        await confirmIdentity(adminSession, "now()-interval '30 minutes'");
        const before = await state();
        const key = KEY();
        const body = {
          resultado: 'DESCARTADO',
          motivo: MOTIVO,
          correccionesIds: [],
        };
        const r = await resolve(id(0x600), '"v1"', body, { key });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.headers['etag']).toBe('"v2"');
        expect(r.body).toMatchObject({ estado: 'RESUELTO', version: 2 });
        expect(r.body.resueltoEn).toMatch(/Z$/);
        expect(await state()).toEqual(before);
        expect(
          await one(
            'SELECT resultado,motivo_resolucion AS motivo FROM criterika.casos_revision WHERE id=$1',
            [id(0x600)],
          ),
        ).toEqual({ resultado: 'DESCARTADO', motivo: MOTIVO });
        const replay = await resolve(id(0x600), '"v1"', body, { key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [200, 'true'],
        );
        expect(replay.body).toEqual(r.body);
        const again = await resolve(id(0x600), '"v2"', body);
        expect([again.status, again.body.code]).toEqual([
          409,
          'STATE_CONFLICT',
        ]);
      });

      it('corregido exige correcciones confirmadas del mismo caso y jugador', async () => {
        await seedPlayer(0x21, 'Beto');
        await seedCase(0x600);
        await seedCase(0x601);
        await seedCase(0x602, { player: P2 });
        await seedCorrection(0x700, 0x600);
        await seedCorrection(0x701, 0x601);
        await seedCorrection(0x702, 0x602, P2);
        const before = await nothing();
        const other = [
          { resultado: 'CORREGIDO', motivo: MOTIVO, correccionesIds: [] },
          {
            resultado: 'CORREGIDO',
            motivo: MOTIVO,
            correccionesIds: [id(0x701)],
          },
          {
            resultado: 'CORREGIDO',
            motivo: MOTIVO,
            correccionesIds: [id(0x700), id(0x701)],
          },
          {
            resultado: 'CORREGIDO',
            motivo: MOTIVO,
            correccionesIds: [id(0x702)],
          },
          {
            resultado: 'CORREGIDO',
            motivo: MOTIVO,
            correccionesIds: [randomUUID()],
          },
          {
            resultado: 'CORREGIDO',
            motivo: MOTIVO,
            correccionesIds: [id(0x700), id(0x700)],
          },
          {
            resultado: 'DESCARTADO',
            motivo: MOTIVO,
            correccionesIds: [id(0x700)],
          },
        ];
        for (const body of other)
          expect(
            (await resolve(id(0x600), '"v1"', body)).status,
            JSON.stringify(body),
          ).toBe(422);
        expect(await nothing()).toEqual(before);
        const ok = await resolve(id(0x600), '"v1"', {
          resultado: 'CORREGIDO',
          motivo: MOTIVO,
          correccionesIds: [id(0x700)],
        });
        expect([ok.status, ok.body.estado]).toEqual([200, 'RESUELTO']);
      });

      it('un caso sin jugador no puede marcarse corregido y sí descartarse', async () => {
        await seedCase(0x600, { player: null });
        const bad = await resolve(id(0x600), '"v1"', {
          resultado: 'CORREGIDO',
          motivo: MOTIVO,
          correccionesIds: [randomUUID()],
        });
        expect(bad.status).toBe(422);
        const ok = await resolve(id(0x600), '"v1"', {
          resultado: 'DESCARTADO',
          motivo: MOTIVO,
          correccionesIds: [],
        });
        expect(ok.status).toBe(200);
      });

      it('precondiciones y forma: 428, 412, 404, 400 y 422 sin efectos', async () => {
        await seedCase(0x600);
        const before = await nothing();
        const good = {
          resultado: 'DESCARTADO',
          motivo: MOTIVO,
          correccionesIds: [],
        };
        const cases: [string | undefined, string, object, number][] = [
          [undefined, id(0x600), good, 428],
          ['"v7"', id(0x600), good, 412],
          ['"v1"', randomUUID(), good, 404],
          ['"v1"', id(0x600), { ...good, resultado: 'OTRO' }, 400],
          ['"v1"', id(0x600), { resultado: 'DESCARTADO', motivo: MOTIVO }, 400],
          ['"v1"', id(0x600), { ...good, extra: true }, 400],
          ['"v1"', id(0x600), { ...good, motivo: 'corto' }, 422],
        ];
        for (const [match, target, body, status] of cases)
          expect(
            (await resolve(target, match, body)).status,
            JSON.stringify([match, body]),
          ).toBe(status);
        expect(await nothing()).toEqual(before);
      });

      it('dos resoluciones simultáneas: una confirma y la otra es conflicto; si falla la auditoría el caso sigue pendiente', async () => {
        await seedCase(0x600);
        const body = {
          resultado: 'DESCARTADO',
          motivo: MOTIVO,
          correccionesIds: [],
        };
        const failed = await failAudit(() => resolve(id(0x600), '"v1"', body));
        expect(failed.status).toBe(500);
        expect((await get(`/review-cases/${id(0x600)}`)).body.estado).toBe(
          'PENDIENTE',
        );
        const results = await Promise.all([
          resolve(id(0x600), '"v1"', body),
          resolve(id(0x600), '"v1"', body),
        ]);
        expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
          200, 409,
        ]);
      });
    });
  },
);
