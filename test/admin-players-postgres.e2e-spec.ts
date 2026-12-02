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

const integrationEnabled = process.env['ADMIN_PLAYERS_HTTP_TEST'] === '1';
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
  'jugadores administrativos con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const api = '/api/v1/admin/players';
    type Call = {
      key?: string;
      body?: object;
      token?: string;
    };
    const get = (path: string, token = adminToken) =>
      request(app.getHttpServer())
        .get(api + path)
        .set('Authorization', `Bearer ${token}`);
    const post = (path: string, o: Call = {}) =>
      request(app.getHttpServer())
        .post(api + path)
        .set('Authorization', `Bearer ${o.token ?? adminToken}`)
        .set('Idempotency-Key', o.key ?? KEY())
        .send(o.body ?? {});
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
    const corrections = () =>
      count(
        'SELECT count(*)::int AS n FROM criterika.correcciones_administrativas',
      );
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
      seed(`DELETE FROM criterika.aceptacion_finalidades; DELETE FROM criterika.aceptaciones_legales;
        DELETE FROM criterika.movimientos_gemas; DELETE FROM criterika.correcciones_administrativas;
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

    it('una sesión de jugador no es administrativa: 401 con Bearer en las ocho operaciones y sin efectos', async () => {
      const before = [await audits(), await ledger(), await keys()];
      for (const path of ['', `/${PLAYER}`, `/${PLAYER}/gem-movements`]) {
        const r = await get(path, playerToken);
        expect([r.status, r.headers['www-authenticate']], path).toEqual([
          401,
          'Bearer',
        ]);
      }
      for (const segment of [
        'personal-data-accesses',
        'legal-acceptance-accesses',
        'gem-adjustments',
        'xp-adjustments',
        'life-adjustments',
        'progress-corrections',
      ])
        expect(
          (
            await post(`/${PLAYER}/${segment}`, {
              token: playerToken,
              body: { cantidad: 1, motivo: MOTIVO },
            })
          ).status,
          segment,
        ).toBe(401);
      expect([await audits(), await ledger(), await keys()]).toEqual(before);
    });

    it('consulta el historial legal desde la aplicación real con IP, versión y auditoría idempotente', async () => {
      await seed(`INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
        VALUES('${id(700)}','${PLAYER}','${id(101)}','${id(102)}',true,true,'2026-11-24T12:34:56Z','192.0.2.55');
        INSERT INTO criterika.aceptacion_finalidades VALUES('${id(700)}','${id(102)}','cuenta')`);
      const key = KEY();
      const body = { motivo: MOTIVO, solicitudPrivacidadId: null };
      const response = await post(`/${PLAYER}/legal-acceptance-accesses`, {
        key,
        body,
      }).expect(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['idempotency-replayed']).toBe('false');
      expect(response.body.items[0]).toMatchObject({
        usuarioId: PLAYER,
        ip: '192.0.2.55',
        terminos: { version: 'prueba-1' },
        aviso: { version: 'prueba-1' },
      });
      expect(response.body.nextCursor).toBeNull();
      const before = await audits();
      const replay = await post(`/${PLAYER}/legal-acceptance-accesses`, {
        key,
        body,
      }).expect(200);
      expect(replay.body).toEqual(response.body);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(await audits()).toBe(before);
      expect(JSON.stringify(response.body)).not.toMatch(
        /contrasena|correo|token/,
      );
    });

    describe('listado y detalle', () => {
      it('solo datos mínimos: ni correo, ni apellidos, ni fecha de nacimiento, ni saldo', async () => {
        const r = await get('').expect(200);
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body.items).toHaveLength(1);
        expect(Object.keys(r.body.items[0]).sort()).toEqual([
          'creadaEn',
          'estado',
          'id',
          'nombreVisible',
        ]);
        expect(JSON.stringify(r.body)).not.toMatch(/example\.invalid|2000-01/);
        expect(r.body.nextCursor).toBeNull();
      });

      it('busca por texto, filtra por estado efectivo y pagina sobre el resultado ya filtrado', async () => {
        for (const n of [0x11, 0x12, 0x13, 0x14])
          await seedPlayer(n, `Beto${n}`);
        await seed(`INSERT INTO criterika.sanciones(jugador_id,tipo,motivo,administrador_id,inicio)
          VALUES ('${id(0x12)}','BLOQUEO','Motivo ficticio','${ADMIN}',now()-interval '1 day'),
                 ('${id(0x14)}','BLOQUEO','Motivo ficticio','${ADMIN}',now()-interval '1 day')`);
        const blocked = await get('?estado=BLOQUEADA&limit=1').expect(200);
        expect(blocked.body.items.map((i: any) => i.id)).toEqual([id(0x12)]);
        const next = await get(
          `?estado=BLOQUEADA&limit=1&cursor=${blocked.body.nextCursor}`,
        ).expect(200);
        expect(next.body.items.map((i: any) => i.id)).toEqual([id(0x14)]);
        expect(next.body.nextCursor).toBeNull();
        const text = await get('?q=beto').expect(200);
        expect(text.body.items).toHaveLength(4);
        expect(
          (await get('?q=beto&estado=ACTIVA').expect(200)).body.items,
        ).toHaveLength(2);
      });

      it('el cursor queda atado a los filtros y al administrador; alterado o ajeno es 400', async () => {
        for (const n of [0x11, 0x12]) await seedPlayer(n, `Beto${n}`);
        const page = await get('?q=Beto&limit=1').expect(200);
        const cursor = page.body.nextCursor as string;
        expect((await get(`?q=Beto&limit=1&cursor=${cursor}`)).status).toBe(
          200,
        );
        for (const query of [
          `?q=Otro&limit=1&cursor=${cursor}`,
          `?limit=1&cursor=${cursor}`,
          `?q=Beto&limit=1&cursor=${cursor}x`,
          '?cursor=basura',
        ]) {
          const r = await get(query);
          expect([r.status, r.body.code], query).toEqual([
            400,
            'INVALID_CURSOR',
          ]);
        }
      });

      it('el detalle trae economía y progreso del jugador; inexistente 404', async () => {
        const r = await get(`/${PLAYER}`).expect(200);
        expect(r.body).toMatchObject({
          jugador: { id: PLAYER, nombreVisible: 'Ana', estado: 'ACTIVA' },
          economia: { gemas: 100, xp: 50, vidas: { totales: 5 } },
          progreso: { nivelesCompletados: 0, unidadesCompletadas: 0 },
        });
        expect(JSON.stringify(r.body)).not.toMatch(/example\.invalid/);
        expect((await get(`/${id(0x999)}`)).status).toBe(404);
      });
    });

    describe('ajuste de gemas', () => {
      it('suma y resta con corrección, movimiento AJUSTE_ADMIN y auditoría del administrador de la sesión', async () => {
        const auditBefore = await audits();
        const key = KEY();
        const r = await post(`/${PLAYER}/gem-adjustments`, {
          key,
          body: { cantidad: 25, motivo: MOTIVO },
        }).expect(201);
        expect(r.headers['idempotency-replayed']).toBe('false');
        expect(r.body).toMatchObject({
          jugadorId: PLAYER,
          campo: 'GEMAS',
          cantidad: 25,
          economia: { gemas: 125 },
        });
        expect(await state()).toMatchObject({ gemas: 125 });
        expect(
          await one(
            `SELECT tipo,cantidad::int AS c,saldo_posterior::int AS s,correccion_id FROM criterika.movimientos_gemas`,
          ),
        ).toEqual({
          tipo: 'AJUSTE_ADMIN',
          c: 25,
          s: 125,
          correccion_id: r.body.id,
        });
        expect(
          await one(
            'SELECT tipo,motivo FROM criterika.correcciones_administrativas WHERE id=$1',
            [r.body.id],
          ),
        ).toEqual({ tipo: 'GEMAS', motivo: MOTIVO });
        const events = (
          await operator.query(
            `SELECT DISTINCT actor_tipo,administrador_id,motivo FROM criterika.eventos_auditoria
             WHERE recurso_tipo IN ('correcciones_administrativas','movimientos_gemas','estados_jugador')`,
          )
        ).rows;
        expect(events).toEqual([
          {
            actor_tipo: 'ADMINISTRADOR',
            administrador_id: ADMIN,
            motivo: MOTIVO,
          },
        ]);
        expect(await audits()).toBeGreaterThan(auditBefore);
        const replay = await post(`/${PLAYER}/gem-adjustments`, {
          key,
          body: { cantidad: 25, motivo: MOTIVO },
        }).expect(201);
        expect(replay.headers['idempotency-replayed']).toBe('true');
        expect(replay.body).toEqual(r.body);
        expect(await ledger()).toBe(1);
        expect(await state()).toMatchObject({ gemas: 125 });
        const other = await post(`/${PLAYER}/gem-adjustments`, {
          key,
          body: { cantidad: 26, motivo: MOTIVO },
        });
        expect([other.status, other.body.code]).toEqual([
          409,
          'IDEMPOTENCY_KEY_REUSED',
        ]);
        await post(`/${PLAYER}/gem-adjustments`, {
          body: { cantidad: -125, motivo: MOTIVO },
        }).expect(201);
        expect(await state()).toMatchObject({ gemas: 0 });
        expect(await ledger()).toBe(2);
      });

      it('un saldo que quedaría negativo es 409 INSUFFICIENT_GEMS y no deja corrección, movimiento, clave ni auditoría', async () => {
        const before = [await audits(), await keys(), await corrections()];
        const r = await post(`/${PLAYER}/gem-adjustments`, {
          body: { cantidad: -101, motivo: MOTIVO },
        });
        expect([r.status, r.body.code]).toEqual([409, 'INSUFFICIENT_GEMS']);
        expect([await audits(), await keys(), await corrections()]).toEqual(
          before,
        );
        expect(await ledger()).toBe(0);
        expect(await state()).toMatchObject({ gemas: 100 });
      });

      it('el caso de revisión debe ser del mismo jugador; uno propio se acepta y queda referenciado', async () => {
        await seedPlayer(0x11, 'Otro');
        await seed(`INSERT INTO criterika.casos_revision(id,jugador_id,tipo,estado,descripcion)
          VALUES ('${id(0x50)}','${id(0x11)}','OTRO','PENDIENTE','Caso ficticio'),
                 ('${id(0x51)}','${PLAYER}','SALDO_INCONSISTENTE','PENDIENTE','Caso ficticio')`);
        const wrong = await post(`/${PLAYER}/gem-adjustments`, {
          body: { cantidad: 1, motivo: MOTIVO, casoRevisionId: id(0x50) },
        });
        expect([wrong.status, wrong.body.code]).toEqual([
          422,
          'VALIDATION_FAILED',
        ]);
        expect(wrong.body.errors[0].path).toBe('/casoRevisionId');
        expect(await corrections()).toBe(0);
        const ok = await post(`/${PLAYER}/gem-adjustments`, {
          body: { cantidad: 1, motivo: MOTIVO, casoRevisionId: id(0x51) },
        }).expect(201);
        expect(
          (
            await one(
              'SELECT caso_revision_id FROM criterika.correcciones_administrativas WHERE id=$1',
              [ok.body.id],
            )
          ).caso_revision_id,
        ).toBe(id(0x51));
      });

      it('jugador inexistente 404 y una cuenta administradora no es un jugador', async () => {
        for (const target of [id(0x999), ADMIN]) {
          const r = await post(`/${target}/gem-adjustments`, {
            body: { cantidad: 1, motivo: MOTIVO },
          });
          expect([r.status, r.body.code], target).toEqual([
            404,
            'RESOURCE_NOT_FOUND',
          ]);
        }
        expect(await corrections()).toBe(0);
      });

      it('dos descuentos simultáneos que no caben juntos: uno se aplica y el otro es 409; el libro cuadra', async () => {
        const results = await Promise.all(
          [0, 1].map(() =>
            post(`/${PLAYER}/gem-adjustments`, {
              body: { cantidad: -80, motivo: MOTIVO },
            }),
          ),
        );
        expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
          201, 409,
        ]);
        expect(results.find((r) => r.status === 409)!.body.code).toBe(
          'INSUFFICIENT_GEMS',
        );
        expect(await state()).toMatchObject({ gemas: 20 });
        expect(await ledger()).toBe(1);
        expect(
          await count(
            'SELECT coalesce(sum(cantidad),0)::int AS n FROM criterika.movimientos_gemas',
          ),
        ).toBe(-80);
      });
    });

    describe('confirmación de identidad reciente', () => {
      const bodies: [string, object][] = [
        ['gem-adjustments', { cantidad: 1, motivo: MOTIVO }],
        ['xp-adjustments', { cantidad: 1, motivo: MOTIVO }],
        ['life-adjustments', { cantidad: -1, motivo: MOTIVO }],
        [
          'progress-corrections',
          { intentoAprobadoId: id(0x400), motivo: MOTIVO },
        ],
        [
          'personal-data-accesses',
          { motivo: MOTIVO, solicitudPrivacidadId: null },
        ],
      ];

      it.each(bodies)(
        '%s sin confirmación o con una de hace más de cinco minutos: 403 REAUTHENTICATION_REQUIRED y nada cambia',
        async (segment, body) => {
          const before = [await audits(), await keys(), await ledger()];
          for (const at of [
            'NULL',
            "now()-interval '5 minutes 1 second'",
          ] as const) {
            await confirmIdentity(adminSession, at);
            const r = await post(`/${PLAYER}/${segment}`, { body });
            expect([r.status, r.body.code], at).toEqual([
              403,
              'REAUTHENTICATION_REQUIRED',
            ]);
          }
          expect([await audits(), await keys(), await ledger()]).toEqual(
            before,
          );
          expect(await corrections()).toBe(0);
        },
      );

      it('la confirmación vence mientras la escritura espera el bloqueo del jugador: 403 y sin efectos', async () => {
        await confirmIdentity(
          adminSession,
          "now()-interval '4 minutes 58 seconds'",
        );
        const before = [await audits(), await keys()];
        const lock = await holder(
          'SELECT cuenta_id FROM criterika.estados_jugador WHERE cuenta_id=$1 FOR UPDATE',
          [PLAYER],
        );
        try {
          const pending = post(`/${PLAYER}/gem-adjustments`, {
            body: { cantidad: 5, motivo: MOTIVO },
          }).then((r) => r);
          await waitUntilBlocked();
          // The session row is shared-locked by the waiting write: the window runs out by itself.
          await new Promise((resolve) => setTimeout(resolve, 2500));
          await lock.release();
          const r = await pending;
          expect([r.status, r.body.code]).toEqual([
            403,
            'REAUTHENTICATION_REQUIRED',
          ]);
        } finally {
          await lock.release(false).catch(() => undefined);
        }
        expect([await audits(), await keys()]).toEqual(before);
        expect(await ledger()).toBe(0);
        expect(await state()).toMatchObject({ gemas: 100 });
      }, 20000);

      /** Waits (observed in the server) on `sql`, lets the window run out and releases. */
      const expireWhileWaiting = async (
        lockSql: string,
        lockParams: unknown[],
        send: () => Promise<request.Response>,
        expireWindow: boolean,
      ) => {
        const lock = await holder(lockSql, lockParams);
        try {
          const pending = send().then((r) => r);
          await waitUntilBlocked();
          // The waiting write shares the session row: the five minutes run out by themselves.
          if (expireWindow)
            await new Promise((resolve) => setTimeout(resolve, 2500));
          await lock.release();
          return await pending;
        } finally {
          await lock.release(false).catch(() => undefined);
        }
      };
      const nearExpiry = () =>
        confirmIdentity(adminSession, "now()-interval '4 minutes 58 seconds'");
      const evidence = async () => ({
        audits: await audits(),
        keys: await keys(),
        ledger: await ledger(),
        corrections: await corrections(),
        approvals: await count(
          'SELECT count(*)::int AS n FROM criterika.aprobaciones_nivel',
        ),
        cards: await count(
          'SELECT count(*)::int AS n FROM criterika.cartas_obtenidas',
        ),
        terms: await count(
          'SELECT count(*)::int AS n FROM criterika.terminos_desbloqueados',
        ),
      });

      describe('repetición del acceso a datos personales', () => {
        const accessBody = { motivo: MOTIVO, solicitudPrivacidadId: null };
        const original = async () => {
          await confirmIdentity();
          const key = KEY();
          const first = await post(`/${PLAYER}/personal-data-accesses`, {
            key,
            body: accessBody,
          }).expect(200);
          return { key, first };
        };
        const replayWithKeyLocked = (key: string, expire: boolean) =>
          expireWhileWaiting(
            'SELECT id FROM criterika.controles_idempotencia FOR UPDATE',
            [],
            () =>
              post(`/${PLAYER}/personal-data-accesses`, {
                key,
                body: accessBody,
              }),
            expire,
          );

        it('la ventana vence mientras la repetición espera la clave: 403, sin perfil y la evidencia previa intacta', async () => {
          const { key } = await original();
          const before = await evidence();
          await nearExpiry();
          const r = await replayWithKeyLocked(key, true);
          expect([r.status, r.body.code]).toEqual([
            403,
            'REAUTHENTICATION_REQUIRED',
          ]);
          expect(JSON.stringify(r.body)).not.toMatch(/Ana|Prueba|example/);
          expect(r.headers['idempotency-replayed']).toBeUndefined();
          expect(await evidence()).toEqual(before);
        }, 20000);

        it('control positivo: con la confirmación vigente la misma espera devuelve la respuesta original', async () => {
          const { key, first } = await original();
          const before = await evidence();
          const r = await replayWithKeyLocked(key, false);
          expect(r.status).toBe(200);
          expect(r.headers['idempotency-replayed']).toBe('true');
          expect(r.body).toEqual(first.body);
          expect(await evidence()).toEqual(before);
        });
      });

      describe('corrección de progreso nueva', () => {
        const correction = (key = KEY()) =>
          post(`/${PLAYER}/progress-corrections`, {
            key,
            body: { intentoAprobadoId: id(0x400), motivo: MOTIVO },
          });
        const withAttemptLocked = (expire: boolean) =>
          expireWhileWaiting(
            'SELECT id FROM criterika.intentos_nivel WHERE id=$1 FOR UPDATE',
            [id(0x400)],
            () => correction(),
            expire,
          );

        it('la ventana vence mientras se espera el intento: 403 y no queda aprobación, recompensa, carta, término, corrección, movimiento, auditoría ni clave', async () => {
          await seedAttempt(0x400);
          const before = await evidence();
          await nearExpiry();
          const r = await withAttemptLocked(true);
          expect([r.status, r.body.code]).toEqual([
            403,
            'REAUTHENTICATION_REQUIRED',
          ]);
          expect(await evidence()).toEqual(before);
          expect(await state()).toMatchObject({ gemas: 100, xp: 50 });
        }, 20000);

        it('control positivo: con la confirmación vigente la misma espera confirma la corrección', async () => {
          await seedAttempt(0x400);
          await confirmIdentity();
          const r = await withAttemptLocked(false);
          expect(r.status, JSON.stringify(r.body)).toBe(201);
          expect(await corrections()).toBe(1);
          expect(await state()).toMatchObject({ gemas: 250, xp: 150 });
        });
      });

      it('sesión revocada mientras la escritura espera: 401 y sin efectos', async () => {
        const extra = await issueAdmin();
        await confirmIdentity(extra.sessionId);
        const before = [await audits(), await keys()];
        const lock = await holder(
          'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
          [ADMIN],
        );
        try {
          const pending = post(`/${PLAYER}/gem-adjustments`, {
            token: extra.accessToken,
            body: { cantidad: 5, motivo: MOTIVO },
          }).then((r) => r);
          await waitUntilBlocked();
          await lock.client.query(
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [extra.sessionId],
          );
          await lock.release();
          expect((await pending).status).toBe(401);
        } finally {
          await lock.release(false).catch(() => undefined);
        }
        expect([await audits(), await keys()]).toEqual(before);
        expect(await ledger()).toBe(0);
      });
    });

    describe('ajuste de XP', () => {
      it('suma XP con corrección y auditoría, sin movimiento de gemas; una XP negativa es 409', async () => {
        const r = await post(`/${PLAYER}/xp-adjustments`, {
          body: { cantidad: 30, motivo: MOTIVO },
        }).expect(201);
        expect(r.body).toMatchObject({ campo: 'XP', economia: { xp: 80 } });
        expect(await state()).toMatchObject({ xp: 80, gemas: 100 });
        expect(await ledger()).toBe(0);
        expect(
          (
            await one(
              'SELECT tipo FROM criterika.correcciones_administrativas WHERE id=$1',
              [r.body.id],
            )
          ).tipo,
        ).toBe('XP');
        const bad = await post(`/${PLAYER}/xp-adjustments`, {
          body: { cantidad: -81, motivo: MOTIVO },
        });
        expect([bad.status, bad.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(await state()).toMatchObject({ xp: 80 });
      });
    });

    describe('ajuste de vidas', () => {
      it('bajar desde cinco inicia el reloj una vez; subir de más es LIFE_CAP_EXCEEDED sin recortar', async () => {
        const r = await post(`/${PLAYER}/life-adjustments`, {
          body: { cantidad: -2, motivo: MOTIVO },
        }).expect(201);
        expect(r.body).toMatchObject({
          campo: 'VIDAS',
          cantidad: -2,
          economia: { vidas: { totales: 3 } },
        });
        const stored = await state();
        expect(stored.vidas).toBe(3);
        expect(stored.reloj).not.toBeNull();
        const clock = stored.reloj as Date;
        await post(`/${PLAYER}/life-adjustments`, {
          body: { cantidad: -1, motivo: MOTIVO },
        }).expect(201);
        expect((await state()).reloj).toEqual(clock);
        const over = await post(`/${PLAYER}/life-adjustments`, {
          body: { cantidad: 4, motivo: MOTIVO },
        });
        expect([over.status, over.body.code]).toEqual([
          409,
          'LIFE_CAP_EXCEEDED',
        ]);
        expect((await state()).vidas).toBe(2);
        await post(`/${PLAYER}/life-adjustments`, {
          body: { cantidad: 3, motivo: MOTIVO },
        }).expect(201);
        expect(await state()).toMatchObject({ vidas: 5, reloj: null });
      });

      it('no retira la vida reservada por un intento en curso', async () => {
        await seedAttempt(0x400, { estado: 'EN_CURSO' });
        await operator.query(
          `UPDATE criterika.estados_jugador SET vidas_totales=1,proxima_regeneracion_en=now()+interval '1 hour' WHERE cuenta_id=$1`,
          [PLAYER],
        );
        const r = await post(`/${PLAYER}/life-adjustments`, {
          body: { cantidad: -1, motivo: MOTIVO },
        });
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect((await state()).vidas).toBe(1);
        expect(await corrections()).toBe(0);
      });
    });

    describe('corrección de progreso', () => {
      it('restaura aprobación, recompensa y movimiento una sola vez desde un intento aprobado propio', async () => {
        await seedAttempt(0x400);
        const key = KEY();
        const r = await post(`/${PLAYER}/progress-corrections`, {
          key,
          body: { intentoAprobadoId: id(0x400), motivo: MOTIVO },
        });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body).toMatchObject({
          jugadorId: PLAYER,
          economia: { gemas: 250, xp: 150 },
        });
        expect(
          await one(
            'SELECT intento_origen_id,gemas_otorgadas AS g FROM criterika.aprobaciones_nivel WHERE jugador_id=$1',
            [PLAYER],
          ),
        ).toEqual({ intento_origen_id: id(0x400), g: 150 });
        expect(
          await one(
            "SELECT tipo,cantidad::int AS c FROM criterika.movimientos_gemas WHERE tipo='RECOMPENSA_NIVEL'",
          ),
        ).toEqual({ tipo: 'RECOMPENSA_NIVEL', c: 150 });
        expect(
          await one(
            'SELECT tipo,intento_aprobado_id,cantidad FROM criterika.correcciones_administrativas',
          ),
        ).toEqual({
          tipo: 'RESTAURACION_PROGRESO',
          intento_aprobado_id: id(0x400),
          cantidad: null,
        });
        const replay = await post(`/${PLAYER}/progress-corrections`, {
          key,
          body: { intentoAprobadoId: id(0x400), motivo: MOTIVO },
        }).expect(201);
        expect(replay.headers['idempotency-replayed']).toBe('true');
        expect(replay.body).toEqual(r.body);
        const again = await post(`/${PLAYER}/progress-corrections`, {
          body: { intentoAprobadoId: id(0x400), motivo: MOTIVO },
        });
        expect([again.status, again.body.code]).toEqual([
          409,
          'STATE_CONFLICT',
        ]);
        expect(await state()).toMatchObject({ gemas: 250, xp: 150 });
        expect(await ledger()).toBe(1);
        expect(await corrections()).toBe(1);
        const detail = await get(`/${PLAYER}`).expect(200);
        expect(detail.body.progreso.nivelesCompletados).toBe(1);
      });

      it('con la aprobación ya creada pero sin recompensa, entrega solo la recompensa faltante', async () => {
        await seedAttempt(0x400);
        await seed(`INSERT INTO criterika.aprobaciones_nivel(id,jugador_id,nivel_id,intento_origen_id,gemas_otorgadas,xp_otorgada)
          VALUES ('${id(0x410)}','${PLAYER}','${id(0x300)}','${id(0x400)}',150,100)`);
        const r = await post(`/${PLAYER}/progress-corrections`, {
          body: { intentoAprobadoId: id(0x400), motivo: MOTIVO },
        }).expect(201);
        expect(r.body.economia).toMatchObject({ gemas: 250, xp: 150 });
        expect(
          await count(
            'SELECT count(*)::int AS n FROM criterika.aprobaciones_nivel',
          ),
        ).toBe(1);
        expect(
          (await one('SELECT aprobacion_id FROM criterika.movimientos_gemas'))
            .aprobacion_id,
        ).toBe(id(0x410));
      });

      it.each([
        ['un intento que no existe', async () => id(0x4ff), 404],
        [
          'un intento de otro jugador',
          async () => {
            await seedPlayer(0x11, 'Otro');
            await seedAttempt(0x401, { player: id(0x11), level: 0x310 });
            return id(0x401);
          },
          404,
        ],
        [
          'un intento que no está aprobado',
          async () => {
            await seedAttempt(0x402, { estado: 'FALLIDO', level: 0x320 });
            return id(0x402);
          },
          409,
        ],
      ])('%s: no se inventan aprobaciones', async (_n, setup, status) => {
        const attempt = await setup();
        const before = [await audits(), await keys()];
        const r = await post(`/${PLAYER}/progress-corrections`, {
          body: { intentoAprobadoId: attempt, motivo: MOTIVO },
        });
        expect(r.status).toBe(status);
        expect([await audits(), await keys()]).toEqual(before);
        expect(await ledger()).toBe(0);
        expect(
          await count(
            'SELECT count(*)::int AS n FROM criterika.aprobaciones_nivel',
          ),
        ).toBe(0);
      });

      it('un nivel ya aprobado por otro intento no se duplica', async () => {
        await seedAttempt(0x400);
        await seedAttempt(0x403);
        await seed(`INSERT INTO criterika.aprobaciones_nivel(id,jugador_id,nivel_id,intento_origen_id,gemas_otorgadas,xp_otorgada)
          VALUES ('${id(0x410)}','${PLAYER}','${id(0x300)}','${id(0x403)}',150,100)`);
        const r = await post(`/${PLAYER}/progress-corrections`, {
          body: { intentoAprobadoId: id(0x400), motivo: MOTIVO },
        });
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(await ledger()).toBe(0);
      });
    });

    describe('movimientos de gemas', () => {
      it('pagina el libro del jugador, sin copiar el motivo privado; cursor de otro jugador es 400', async () => {
        for (const cantidad of [10, 20, 30])
          await post(`/${PLAYER}/gem-adjustments`, {
            body: { cantidad, motivo: 'Motivo privado del administrador.' },
          }).expect(201);
        const first = await get(`/${PLAYER}/gem-movements?limit=2`).expect(200);
        expect(first.body.items.map((m: any) => m.cantidad)).toEqual([30, 20]);
        expect(first.body.items[0]).toMatchObject({
          tipo: 'AJUSTE_ADMIN',
          saldoPosterior: 160,
          descripcion: 'Ajuste administrativo',
        });
        expect(JSON.stringify(first.body)).not.toContain('privado');
        const second = await get(
          `/${PLAYER}/gem-movements?limit=2&cursor=${first.body.nextCursor}`,
        ).expect(200);
        expect(second.body.items.map((m: any) => m.cantidad)).toEqual([10]);
        expect(second.body.nextCursor).toBeNull();
        await seedPlayer(0x11, 'Otro');
        const foreign = await get(
          `/${id(0x11)}/gem-movements?cursor=${first.body.nextCursor}`,
        );
        expect([foreign.status, foreign.body.code]).toEqual([
          400,
          'INVALID_CURSOR',
        ]);
        expect((await get(`/${id(0x999)}/gem-movements`)).status).toBe(404);
        expect(
          (await get(`/${id(0x11)}/gem-movements`).expect(200)).body.items,
        ).toEqual([]);
      });
    });

    describe('acceso a datos personales', () => {
      const body = { motivo: MOTIVO, solicitudPrivacidadId: null };

      it('devuelve el perfil y deja el evento con quién accedió y el motivo, sin copiar datos personales', async () => {
        const auditBefore = await audits();
        const r = await post(`/${PLAYER}/personal-data-accesses`, { body });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body).toMatchObject({
          id: PLAYER,
          nombre: 'Ana',
          apellidos: 'Prueba',
          correo: 'ana.prueba@example.invalid',
          estado: 'ACTIVA',
        });
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body.contrasenaHash).toBeUndefined();
        expect(JSON.stringify(r.body)).not.toMatch(/argon2|hash|token/i);
        expect(await audits()).toBe(auditBefore + 1);
        const event = await one(
          `SELECT actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,motivo,cambios_permitidos::text AS cambios,request_id::text AS request
           FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'`,
        );
        expect(event).toMatchObject({
          actor_tipo: 'ADMINISTRADOR',
          administrador_id: ADMIN,
          recurso_tipo: 'cuentas',
          recurso_id: PLAYER,
          motivo: MOTIVO,
          cambios: '[]',
          request: r.headers['x-request-id'],
        });
        expect(JSON.stringify(event)).not.toMatch(/Ana|Prueba|example/);
        expect(
          await count(
            `SELECT count(*)::int AS n FROM criterika.auditoria_sujetos s JOIN criterika.eventos_auditoria e ON e.id=s.evento_id
             WHERE e.accion='ACCESO_DATOS_PERSONALES' AND s.cuenta_id=$1`,
            [PLAYER],
          ),
        ).toBe(1);
      });

      it('la repetición con la misma clave no duplica el evento y la respuesta guardada va cifrada', async () => {
        const key = KEY();
        const first = await post(`/${PLAYER}/personal-data-accesses`, {
          key,
          body,
        }).expect(200);
        const replay = await post(`/${PLAYER}/personal-data-accesses`, {
          key,
          body,
        }).expect(200);
        expect(replay.headers['idempotency-replayed']).toBe('true');
        expect(replay.body).toEqual(first.body);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
          ),
        ).toBe(1);
        const stored = await one(
          `SELECT position('ana.prueba'::bytea IN respuesta_cifrada) AS posicion FROM criterika.controles_idempotencia
           WHERE respuesta_cifrada IS NOT NULL ORDER BY creado_en DESC LIMIT 1`,
        );
        expect(stored.posicion).toBe(0);
      });

      it('una solicitud de privacidad del mismo titular se acepta; la de otro titular es 422 y no registra el acceso', async () => {
        await seedPlayer(0x11, 'Otro');
        const base = `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,limite_respuesta_en,estado)
          VALUES `;
        await seed(
          `${base} ('${id(0x60)}','F-1','${PLAYER}','Ana','a@example.invalid','ACCESO','TODOS_MIS_DATOS','Solicitud ficticia',now()+interval '20 days','RECIBIDA'),
          ('${id(0x61)}','F-2','${id(0x11)}','Otro','o@example.invalid','ACCESO','TODOS_MIS_DATOS','Solicitud ficticia',now()+interval '20 days','RECIBIDA')`,
        );
        const wrong = await post(`/${PLAYER}/personal-data-accesses`, {
          body: { motivo: MOTIVO, solicitudPrivacidadId: id(0x61) },
        });
        expect([wrong.status, wrong.body.code]).toEqual([
          422,
          'VALIDATION_FAILED',
        ]);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
          ),
        ).toBe(0);
        await post(`/${PLAYER}/personal-data-accesses`, {
          body: { motivo: MOTIVO, solicitudPrivacidadId: id(0x60) },
        }).expect(200);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
          ),
        ).toBe(1);
      });

      it('si la auditoría falla no se entrega el perfil ni queda la clave', async () => {
        await operator.query(
          'ALTER FUNCTION criterika.registrar_acceso_datos_personales(uuid,uuid) RENAME TO registrar_acceso_respaldo',
        );
        try {
          const before = await keys();
          const r = await post(`/${PLAYER}/personal-data-accesses`, { body });
          expect(r.status).toBe(500);
          expect(JSON.stringify(r.body)).not.toContain('ana.prueba');
          expect(await keys()).toBe(before);
        } finally {
          await operator.query(
            'ALTER FUNCTION criterika.registrar_acceso_respaldo(uuid,uuid) RENAME TO registrar_acceso_datos_personales',
          );
        }
      });

      it('el rol de la aplicación no puede escribir directamente en la auditoría ni llamar la función sin contexto de administrador', async () => {
        const app_ = new Pool({
          connectionString: process.env['PERSISTENCE_TEST_URL'],
          max: 1,
        });
        try {
          await expect(
            app_.query(
              `INSERT INTO criterika.eventos_auditoria(actor_tipo,accion,recurso_tipo,ocurrido_en,request_id,resultado,expira_en)
               VALUES('SISTEMA','X','cuentas',now(),gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')`,
            ),
          ).rejects.toThrow();
          await expect(
            app_.query(
              'SELECT criterika.registrar_acceso_datos_personales($1::uuid,NULL)',
              [PLAYER],
            ),
          ).rejects.toThrow(/Operaci/);
        } finally {
          await app_.end();
        }
      });
    });
  },
);
