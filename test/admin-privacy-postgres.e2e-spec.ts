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

const integrationEnabled = process.env['ADMIN_PRIVACY_HTTP_TEST'] === '1';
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
  'privacidad administrativa con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const api = '/api/v1/admin/privacy';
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
        DELETE FROM control_sql.trabajos_eliminacion; DELETE FROM criterika.controles_eliminacion;
        DELETE FROM criterika.restricciones_tratamiento; DELETE FROM criterika.pasos_ejecucion_privacidad;
        DELETE FROM criterika.ejecuciones_privacidad; DELETE FROM criterika.resolucion_finalidades;
        DELETE FROM criterika.resoluciones_privacidad; DELETE FROM criterika.verificacion_adjuntos;
        DELETE FROM criterika.verificaciones_identidad_privacidad; DELETE FROM criterika.ampliaciones_privacidad;
        DELETE FROM criterika.comunicaciones_privacidad; DELETE FROM criterika.adjuntos_privacidad;
        DELETE FROM criterika.solicitud_finalidades; DELETE FROM criterika.archivos;
        DELETE FROM criterika.solicitudes_privacidad; DELETE FROM criterika.controles_idempotencia;
        DELETE FROM criterika.auditoria_sujetos; DELETE FROM criterika.eventos_auditoria;
        DELETE FROM criterika.estados_jugador WHERE cuenta_id<>'${PLAYER}';
        DELETE FROM criterika.cuentas WHERE rol='JUGADOR' AND id<>'${PLAYER}';
        UPDATE criterika.cuentas SET nombre='Ana',situacion_operativa='HABILITADA' WHERE id='${PLAYER}';
        UPDATE criterika.estados_jugador SET gemas_saldo=100,xp_total=50,vidas_totales=5,proxima_regeneracion_en=NULL
         WHERE cuenta_id='${PLAYER}'`);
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

    const R = (n: number) => id(0x700 + n);
    const day = 86_400_000;
    const seedRequest = (
      n: number,
      o: {
        tipo?: string;
        estado?: string;
        player?: string | null;
        verified?: boolean;
        rect?: { campo: string; valor: string }[];
        purposes?: string[];
        respuestaEn?: string;
        ejecucionEn?: string | null;
        agoHours?: number;
      } = {},
    ) => {
      const player = o.player === undefined ? PLAYER : o.player;
      return seed(`INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,rectificaciones_solicitadas,estado,recibida_en,limite_respuesta_en,limite_ejecucion_en,identidad_verificada_en)
        VALUES ('${R(n)}','FOLIO-${n}',${player ? `'${player}'` : 'NULL'},'Ana Prueba','ana.prueba@example.invalid','${o.tipo ?? 'RECTIFICACION'}','TODOS_MIS_DATOS','Descripción ficticia',
          '${JSON.stringify(o.rect ?? [])}'::jsonb,'${o.estado ?? 'RECIBIDA'}',now()-interval '${o.agoHours ?? 1} hours',
          ${o.respuestaEn ? `'${o.respuestaEn}'` : "now()+interval '20 days'"},
          ${o.ejecucionEn ? `'${o.ejecucionEn}'` : 'NULL'},
          ${o.verified ? 'now()' : 'NULL'});
        ${(o.purposes ?? []).map((p) => `INSERT INTO criterika.solicitud_finalidades VALUES ('${R(n)}','${p}');`).join('\n')}`);
    };
    const seedResolved = async (
      n: number,
      tipo: string,
      o: {
        resultado?: string;
        rect?: { campo: string; valor: string }[];
        purposes?: string[];
        hold?: boolean | string;
        ejecucionEn?: boolean;
      } = {},
    ) => {
      await seedRequest(n, {
        tipo,
        estado: 'RESUELTA',
        verified: true,
        rect:
          tipo === 'RECTIFICACION'
            ? (o.rect ?? [{ campo: 'nombre', valor: 'Ana María' }])
            : [],
        purposes: o.purposes ?? [],
      });
      await seed(`INSERT INTO criterika.resoluciones_privacidad(id,solicitud_id,resultado,motivo_privado,fundamento,rectificaciones_aprobadas,datos_conservados,bloqueo_hasta)
        VALUES ('${R(n + 50)}','${R(n)}','${o.resultado ?? 'PROCEDENTE'}','Motivo ficticio','Fundamento ficticio',
          '${JSON.stringify(tipo === 'RECTIFICACION' ? (o.rect ?? [{ campo: 'nombre', valor: 'Ana María' }]) : [])}'::jsonb,
          '${o.hold ? '["dato"]' : '[]'}'::jsonb,${o.hold ? `now()+interval '${o.hold === true ? '30 days' : o.hold}'` : 'NULL'});
        ${(o.purposes ?? []).map((p) => `INSERT INTO criterika.resolucion_finalidades VALUES ('${R(n + 50)}','${p}');`).join('\n')}`);
    };
    const seedEvidence = (n: number, request: number, owner = PLAYER) =>
      seed(`INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,ancho,alto,sha256,estado,propietario_cuenta_id)
        VALUES ('${id(n)}','privacy/evidence/${id(n)}','EVIDENCIA_PRIVACIDAD','image/png',100,8,6,decode(repeat('ab',32),'hex'),'ACTIVO','${owner}');
        INSERT INTO criterika.adjuntos_privacidad(solicitud_id,archivo_id) VALUES ('${R(request)}','${id(n)}')`);
    const row = (n: number) =>
      one(
        `SELECT estado,version::int AS version,identidad_verificada_en AS verificada,limite_respuesta_en AS respuesta,limite_ejecucion_en AS ejecucion
           FROM criterika.solicitudes_privacidad WHERE id=$1`,
        [R(n)],
      );
    const tables = (name: string) =>
      count(`SELECT count(*)::int AS n FROM criterika.${name}`);
    const accountName = () =>
      one('SELECT nombre FROM criterika.cuentas WHERE id=$1', [PLAYER]).then(
        (r) => r.nombre as string,
      );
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
    const V = (n: number) => `"v${n}"`;
    const check = (
      n: number,
      match: string | undefined,
      body: object,
      o: Call = {},
    ) =>
      post(`/requests/${R(n)}/identity-checks`, {
        ...o,
        ...(match ? { match } : {}),
        body,
      });
    const resolution = (
      n: number,
      match: string | undefined,
      body: Partial<Record<string, unknown>> = {},
      o: Call = {},
    ) =>
      post(`/requests/${R(n)}/resolutions`, {
        ...o,
        ...(match ? { match } : {}),
        body: {
          resultado: 'PROCEDENTE',
          motivo: 'Identidad acreditada.',
          fundamento: 'Solicitud del titular.',
          bloqueoHasta: null,
          datosConservados: [],
          ...body,
        },
      });
    const execute = (n: number, match: string | undefined, o: Call = {}) =>
      post(`/requests/${R(n)}/executions`, {
        ...o,
        ...(match ? { match } : {}),
        body: o.body ?? { motivo: MOTIVO },
      });

    describe('consultas', () => {
      it('lista la bandeja de la más reciente a la más antigua, con filtros y paginación', async () => {
        await seedRequest(1, {
          agoHours: 3,
          estado: 'RECIBIDA',
          tipo: 'ACCESO',
        });
        await seedRequest(2, {
          agoHours: 2,
          estado: 'EN_REVISION',
          tipo: 'RECTIFICACION',
          verified: true,
        });
        await seedRequest(3, {
          agoHours: 1,
          estado: 'RECIBIDA',
          tipo: 'ACCESO',
        });
        const all = await get('/requests');
        expect(all.status).toBe(200);
        expect(all.headers['cache-control']).toBe('no-store');
        expect(all.body.items.map((i: any) => i.id)).toEqual([
          R(3),
          R(2),
          R(1),
        ]);
        expect(all.body.nextCursor).toBeNull();
        const first = await get('/requests?limit=2');
        expect(first.body.items.map((i: any) => i.id)).toEqual([R(3), R(2)]);
        const second = await get(
          `/requests?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
        );
        expect(second.body.items.map((i: any) => i.id)).toEqual([R(1)]);
        expect(
          (await get('/requests?estado=RECIBIDA')).body.items,
        ).toHaveLength(2);
        expect(
          (await get('/requests?tipo=RECTIFICACION')).body.items.map(
            (i: any) => i.id,
          ),
        ).toEqual([R(2)]);
        expect((await get('/requests?estado=INEXISTENTE')).status).toBe(422);
        expect((await get('/requests?otro=1')).status).toBe(400);
        expect((await get('/requests?cursor=basura')).status).toBe(400);
        // A cursor belongs to its filters.
        expect(
          (
            await get(
              `/requests?estado=RECIBIDA&cursor=${encodeURIComponent(first.body.nextCursor)}`,
            )
          ).status,
        ).toBe(400);
      });

      it('muestra el expediente completo con ETag y 404 o 400 donde corresponde', async () => {
        await seedResolved(4, 'OPOSICION', { purposes: ['ANALITICA'] });
        await seedEvidence(0x900, 4);
        await seed(
          `INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado) VALUES ('${R(4)}','SOLICITANTE','Hola');`,
        );
        const r = await get(`/requests/${R(4)}`);
        expect(r.status).toBe(200);
        expect(r.headers['etag']).toBe(V(1));
        expect(r.body).toMatchObject({
          id: R(4),
          tipo: 'OPOSICION',
          estado: 'RESUELTA',
          identidadVerificada: true,
          usuarioId: PLAYER,
          evidenciasMediaIds: [id(0x900)],
          finalidadesSolicitadasIds: ['ANALITICA'],
          completadaEn: null,
          ejecuciones: [],
          resolucion: {
            resultado: 'PROCEDENTE',
            finalidadesAfectadasIds: ['ANALITICA'],
            bloqueoHasta: null,
          },
        });
        expect(r.body.mensajes).toHaveLength(1);
        expect((await get(`/requests/${R(99)}`)).status).toBe(404);
        expect((await get('/requests/no-es-uuid')).status).toBe(400);
        expect((await get(`/executions/${R(99)}`)).status).toBe(404);
      });

      it('sin sesión administrativa: 401 con Bearer en las nueve operaciones y sin efectos', async () => {
        await seedRequest(5);
        const before = [await audits(), await keys()];
        const base = request(app.getHttpServer());
        const calls = [
          base.get(`${api}/requests`),
          base.get(`${api}/requests/${R(5)}`),
          base.post(`${api}/requests/${R(5)}/identity-checks`).send({}),
          base.post(`${api}/requests/${R(5)}/messages`).send({}),
          base.post(`${api}/requests/${R(5)}/extensions`).send({}),
          base.post(`${api}/requests/${R(5)}/resolutions`).send({}),
          base.post(`${api}/requests/${R(5)}/executions`).send({}),
          base.get(`${api}/executions/${R(5)}`),
          base.get(`${api}/requests/${R(5)}/export`),
        ];
        for (const call of calls) {
          const r = await call.set('Authorization', `Bearer ${playerToken}`);
          expect(r.status).toBe(401);
          expect(r.headers['www-authenticate']).toBe('Bearer');
        }
        expect([await audits(), await keys()]).toEqual(before);
      });
    });

    describe('verificación de identidad', () => {
      const body = (o: object = {}) => ({
        resultado: 'VERIFICADA',
        motivo: 'Documento cotejado en persona.',
        evidenciasMediaIds: [],
        ...o,
      });

      it('verificada: pasa a revisión, sube la versión y deja constancia auditada', async () => {
        await seedRequest(6);
        const r = await check(6, V(1), body());
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.headers['etag']).toBe(V(2));
        expect(r.headers['idempotency-replayed']).toBe('false');
        expect(r.body).toMatchObject({
          estado: 'EN_REVISION',
          identidadVerificada: true,
          version: 2,
        });
        expect((await row(6)).verificada).not.toBeNull();
        expect(await tables('verificaciones_identidad_privacidad')).toBe(1);
        expect(await audits()).toBeGreaterThan(0);
      });

      it('requiere evidencia o no acreditada: sigue en verificación y no marca la identidad', async () => {
        await seedRequest(7);
        const r = await check(
          7,
          V(1),
          body({ resultado: 'REQUIERE_EVIDENCIA' }),
        );
        expect(r.body).toMatchObject({
          estado: 'VERIFICANDO_IDENTIDAD',
          identidadVerificada: false,
          version: 2,
        });
        const again = await check(
          7,
          V(2),
          body({ resultado: 'NO_ACREDITADA' }),
        );
        expect(again.body).toMatchObject({
          estado: 'VERIFICANDO_IDENTIDAD',
          identidadVerificada: false,
          version: 3,
        });
        expect(await tables('verificaciones_identidad_privacidad')).toBe(2);
      });

      it('solo vincula adjuntos del expediente', async () => {
        await seedRequest(8);
        await seedRequest(9);
        await seedEvidence(0x901, 8);
        await seedEvidence(0x902, 9);
        const foreign = await check(
          8,
          V(1),
          body({ evidenciasMediaIds: [id(0x902)] }),
        );
        expect([foreign.status, foreign.body.errors?.[0]?.code]).toEqual([
          422,
          'EVIDENCE_NOT_OF_REQUEST',
        ]);
        expect(await tables('verificaciones_identidad_privacidad')).toBe(0);
        const own = await check(
          8,
          V(1),
          body({ evidenciasMediaIds: [id(0x901)] }),
        );
        expect(own.status).toBe(200);
        expect(await tables('verificacion_adjuntos')).toBe(1);
      });

      it('versión, estado y forma: 428, 412, 409, 400 y 422 sin efectos', async () => {
        await seedRequest(10);
        await seedRequest(11, { estado: 'EN_REVISION', verified: true });
        expect((await check(10, undefined, body())).status).toBe(428);
        expect((await check(10, V(7), body())).status).toBe(412);
        expect((await check(11, V(1), body())).status).toBe(409);
        expect((await check(99, V(1), body())).status).toBe(404);
        expect(
          (await check(10, V(1), { resultado: 'VERIFICADA' })).status,
        ).toBe(400);
        expect((await check(10, V(1), body({ extra: 1 }))).status).toBe(400);
        expect(
          (await check(10, V(1), body({ resultado: 'OTRO' }))).status,
        ).toBe(400);
        expect((await check(10, V(1), body({ motivo: 'corto' }))).status).toBe(
          422,
        );
        expect(
          (await check(10, V(1), body({ evidenciasMediaIds: [id(1), id(1)] })))
            .status,
        ).toBe(422);
        expect(await tables('verificaciones_identidad_privacidad')).toBe(0);
        expect((await row(10)).version).toBe(1);
      });

      it('misma clave: repite la respuesta sin duplicar; con otro cuerpo, 409', async () => {
        await seedRequest(12);
        const key = KEY();
        const first = await check(12, V(1), body(), { key });
        const replay = await check(12, V(1), body(), { key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [200, 'true'],
        );
        expect(replay.body).toEqual(first.body);
        expect(await tables('verificaciones_identidad_privacidad')).toBe(1);
        const reused = await check(
          12,
          V(1),
          body({ motivo: 'Otro motivo distinto.' }),
          { key },
        );
        expect([reused.status, reused.body.code]).toEqual([
          409,
          'IDEMPOTENCY_KEY_REUSED',
        ]);
      });

      it('si falla la auditoría no se confirma ni el cambio ni la clave', async () => {
        await seedRequest(13);
        const before = await keys();
        const r = await failAudit(() => check(13, V(1), body()));
        expect(r.status).toBeGreaterThanOrEqual(500);
        expect((await row(13)).version).toBe(1);
        expect(await tables('verificaciones_identidad_privacidad')).toBe(0);
        expect(await keys()).toBe(before);
      });
    });

    describe('mensajes', () => {
      const send = (
        n: number,
        match: string | undefined,
        mensaje: unknown,
        o: Call = {},
      ) =>
        post(`/requests/${R(n)}/messages`, {
          ...o,
          ...(match ? { match } : {}),
          body: { mensaje },
        });

      it('registra el requerimiento, sube la versión y la auditoría no copia el texto', async () => {
        await seedRequest(14);
        const text = 'Favor de aportar comprobante de domicilio vigente.';
        const r = await send(14, V(1), text);
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ mensaje: text });
        expect(r.body.id).toMatch(/^[0-9a-f-]{36}$/);
        expect((await row(14)).version).toBe(2);
        const leaked = await count(
          'SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE motivo LIKE $1',
          ['%comprobante%'],
        );
        expect(leaked).toBe(0);
        expect((await get(`/requests/${R(14)}`)).body.mensajes).toHaveLength(1);
      });

      it('rechaza un caso cerrado, una versión vieja y mensajes mal formados', async () => {
        await seedRequest(15, { estado: 'COMPLETADA', verified: true });
        await seedRequest(16);
        expect((await send(15, V(1), 'Hola')).status).toBe(409);
        expect((await send(16, V(5), 'Hola')).status).toBe(412);
        expect((await send(16, undefined, 'Hola')).status).toBe(428);
        expect((await send(16, V(1), '')).status).toBe(422);
        expect((await send(16, V(1), 'x'.repeat(2001))).status).toBe(422);
        expect((await send(16, V(1), 5)).status).toBe(400);
        expect(await tables('comunicaciones_privacidad')).toBe(0);
      });
    });

    describe('ampliaciones', () => {
      const extend = (
        n: number,
        match: string | undefined,
        fase: string,
        o: Call = {},
      ) =>
        post(`/requests/${R(n)}/extensions`, {
          ...o,
          ...(match ? { match } : {}),
          body: { fase, motivo: 'Complejidad de la solicitud.' },
        });

      it('respuesta: suma 20 días al plazo actual y solo una vez', async () => {
        await seedRequest(17);
        const before = +(await row(17)).respuesta;
        const r = await extend(17, V(1), 'RESPUESTA');
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(+new Date(r.body.limiteRespuestaEn)).toBe(before + 20 * day);
        expect(r.body.version).toBe(2);
        const second = await extend(17, V(2), 'RESPUESTA');
        expect([second.status, second.body.code]).toEqual([
          409,
          'STATE_CONFLICT',
        ]);
        expect(await tables('ampliaciones_privacidad')).toBe(1);
      });

      it('ejecución: exige fase abierta y suma 15 días; no es retroactiva', async () => {
        await seedRequest(18);
        await seedRequest(19, {
          estado: 'RESUELTA',
          verified: true,
          ejecucionEn: new Date(Date.now() + 10 * day).toISOString(),
        });
        await seedRequest(20, {
          respuestaEn: new Date(Date.now() - day).toISOString(),
        });
        expect((await extend(18, V(1), 'EJECUCION')).status).toBe(409);
        expect((await extend(20, V(1), 'RESPUESTA')).status).toBe(409);
        const before = +(await row(19)).ejecucion;
        const r = await extend(19, V(1), 'EJECUCION');
        expect(r.status).toBe(200);
        expect(+new Date(r.body.limiteEjecucionEn)).toBe(before + 15 * day);
        expect(await tables('ampliaciones_privacidad')).toBe(1);
      });

      it('forma y precondiciones: 400, 422, 412 y 428', async () => {
        await seedRequest(21);
        expect((await extend(21, V(1), 'OTRA')).status).toBe(400);
        const short = await post(`/requests/${R(21)}/extensions`, {
          match: V(1),
          body: { fase: 'RESPUESTA', motivo: 'corto' },
        });
        expect(short.status).toBe(422);
        expect((await extend(21, V(9), 'RESPUESTA')).status).toBe(412);
        expect((await extend(21, undefined, 'RESPUESTA')).status).toBe(428);
        expect(await tables('ampliaciones_privacidad')).toBe(0);
      });
    });

    describe('resoluciones', () => {
      it('exige confirmación de identidad reciente: 403 y sin efectos', async () => {
        await seedRequest(22, {
          estado: 'EN_REVISION',
          verified: true,
          rect: [{ campo: 'nombre', valor: 'Ana María' }],
        });
        await confirmIdentity(adminSession, "now()-interval '10 minutes'");
        const before = await audits();
        const r = await resolution(22, V(1), {
          rectificacionesAprobadas: [{ campo: 'NOMBRE', valor: 'Ana María' }],
        });
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(await tables('resoluciones_privacidad')).toBe(0);
        expect(await audits()).toBe(before);
      });

      it('rectificación procedente: guarda la resolución con los nombres de columna y pasa a resuelta', async () => {
        await seedRequest(23, {
          estado: 'EN_REVISION',
          verified: true,
          rect: [{ campo: 'nombre', valor: 'Ana María' }],
        });
        const r = await resolution(23, V(1), {
          rectificacionesAprobadas: [{ campo: 'NOMBRE', valor: 'Ana María' }],
        });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body).toMatchObject({
          estado: 'RESUELTA',
          version: 2,
          resolucion: {
            resultado: 'PROCEDENTE',
            rectificacionesAprobadas: [{ campo: 'NOMBRE', valor: 'Ana María' }],
          },
        });
        expect(
          (
            await one(
              'SELECT rectificaciones_aprobadas AS r FROM criterika.resoluciones_privacidad',
            )
          ).r,
        ).toEqual([{ campo: 'nombre', valor: 'Ana María' }]);
        expect(await accountName()).toBe('Ana');
      });

      it('sin identidad acreditada solo puede ser improcedente', async () => {
        await seedRequest(24);
        const denied = await resolution(24, V(1));
        expect([denied.status, denied.body.code]).toEqual([
          403,
          'IDENTITY_NOT_VERIFIED',
        ]);
        const no = await resolution(24, V(1), {
          resultado: 'IMPROCEDENTE',
          fundamento: 'No acreditó identidad.',
        });
        expect(no.status).toBe(200);
        expect(no.body).toMatchObject({
          estado: 'RESUELTA',
          identidadVerificada: false,
        });
      });

      it('rechaza lo que no corresponde a la petición con 422 y errores de ruta', async () => {
        await seedRequest(25, {
          estado: 'EN_REVISION',
          verified: true,
          rect: [{ campo: 'nombre', valor: 'Ana María' }],
        });
        await seedRequest(26, {
          tipo: 'OPOSICION',
          estado: 'EN_REVISION',
          verified: true,
          purposes: ['ANALITICA'],
        });
        await seedRequest(27, {
          tipo: 'ACCESO',
          estado: 'EN_REVISION',
          verified: true,
        });
        const code = (r: request.Response) => [
          r.status,
          r.body.errors?.[0]?.code,
        ];
        expect(
          code(
            await resolution(25, V(1), {
              rectificacionesAprobadas: [{ campo: 'APELLIDOS', valor: 'Otro' }],
            }),
          ),
        ).toEqual([422, 'CORRECTION_NOT_REQUESTED']);
        expect(
          code(await resolution(25, V(1), { rectificacionesAprobadas: [] })),
        ).toEqual([422, 'CORRECTIONS_REQUIRED']);
        expect(
          code(
            await resolution(26, V(1), {
              finalidadesAfectadasIds: ['OTRA_FINALIDAD'],
            }),
          ),
        ).toEqual([422, 'PURPOSES_NOT_REQUESTED']);
        expect(code(await resolution(26, V(1)))).toEqual([
          422,
          'PURPOSES_NOT_REQUESTED',
        ]);
        expect(
          code(
            await resolution(27, V(1), {
              rectificacionesAprobadas: [{ campo: 'NOMBRE', valor: 'X' }],
            }),
          ),
        ).toEqual([422, 'NOT_A_RECTIFICATION']);
        const far = new Date(Date.now() + 200 * day).toISOString();
        expect(
          code(
            await resolution(27, V(1), {
              bloqueoHasta: far,
              datosConservados: ['dato'],
            }),
          ),
        ).toEqual([422, 'HOLD_OUT_OF_RANGE']);
        expect(
          (
            await resolution(27, V(1), {
              bloqueoHasta: new Date(Date.now() + day).toISOString(),
            })
          ).status,
        ).toBe(422);
        expect(
          (await resolution(27, V(1), { datosConservados: ['dato'] })).status,
        ).toBe(422);
        expect(await tables('resoluciones_privacidad')).toBe(0);
      });

      it('la fecha de nacimiento debe ser de una persona mayor de edad', async () => {
        const young = new Date(Date.now() - 10 * 365 * day)
          .toISOString()
          .slice(0, 10);
        await seedRequest(28, {
          estado: 'EN_REVISION',
          verified: true,
          rect: [{ campo: 'fecha_nacimiento', valor: young }],
        });
        const r = await resolution(28, V(1), {
          rectificacionesAprobadas: [
            { campo: 'FECHA_NACIMIENTO', valor: young },
          ],
        });
        expect([r.status, r.body.errors?.[0]?.code]).toEqual([
          422,
          'UNDERAGE_BIRTH_DATE',
        ]);
        const bad = await resolution(28, V(1), {
          rectificacionesAprobadas: [
            { campo: 'FECHA_NACIMIENTO', valor: '2000-02-31' },
          ],
        });
        expect(bad.status).toBe(422);
        const email = await resolution(28, V(1), {
          rectificacionesAprobadas: [
            { campo: 'CORREO', valor: 'otro@example.invalid' },
          ],
        });
        expect(email.status).toBe(422);
      });

      it('bloqueo con fecha y datos mínimos queda en la resolución', async () => {
        await seedRequest(29, {
          tipo: 'ACCESO',
          estado: 'EN_REVISION',
          verified: true,
        });
        const until = new Date(Date.now() + 30 * day).toISOString();
        const r = await resolution(29, V(1), {
          resultado: 'PARCIAL',
          bloqueoHasta: until,
          datosConservados: ['Registro de auditoría'],
        });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.resolucion).toMatchObject({
          resultado: 'PARCIAL',
          datosConservados: ['Registro de auditoría'],
          bloqueoHasta: until,
        });
      });

      it('una segunda resolución o una versión vieja no cambian nada', async () => {
        await seedRequest(30, {
          tipo: 'ACCESO',
          estado: 'EN_REVISION',
          verified: true,
        });
        expect((await resolution(30, V(4))).status).toBe(412);
        expect((await resolution(30, undefined)).status).toBe(428);
        expect((await resolution(30, V(1))).status).toBe(200);
        expect((await resolution(30, V(2))).status).toBe(409);
        expect(await tables('resoluciones_privacidad')).toBe(1);
      });

      it('dos resoluciones simultáneas: una gana y la otra recibe conflicto', async () => {
        await seedRequest(31, {
          tipo: 'ACCESO',
          estado: 'EN_REVISION',
          verified: true,
        });
        const results = await Promise.all([
          resolution(31, V(1)),
          resolution(31, V(1)),
        ]);
        expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
          200, 412,
        ]);
        expect(await tables('resoluciones_privacidad')).toBe(1);
      });

      it('si falla la auditoría no queda resolución ni cambio de estado', async () => {
        await seedRequest(32, {
          tipo: 'ACCESO',
          estado: 'EN_REVISION',
          verified: true,
        });
        const r = await failAudit(() => resolution(32, V(1)));
        expect(r.status).toBeGreaterThanOrEqual(500);
        expect(await tables('resoluciones_privacidad')).toBe(0);
        expect((await row(32)).estado).toBe('EN_REVISION');
      });
    });

    describe('ejecuciones', () => {
      it('rectificación: aplica el cambio, completa la solicitud y responde 202 sin pasos pendientes', async () => {
        await seedResolved(33, 'RECTIFICACION');
        const r = await execute(33, V(1));
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body).toMatchObject({
          solicitudId: R(33),
          estado: 'COMPLETADA',
          pasosPendientes: [],
          codigoError: null,
        });
        expect(await accountName()).toBe('Ana María');
        const done = await row(33);
        expect(done.estado).toBe('COMPLETADA');
        const found = await get(`/executions/${r.body.id}`);
        expect(found.body).toEqual(r.body);
        const detail = await get(`/requests/${R(33)}`);
        expect(detail.body.completadaEn).not.toBeNull();
        expect(detail.body.ejecuciones).toHaveLength(1);
      });

      it('misma clave repite la respuesta guardada; otra clave sobre un caso cerrado, 409', async () => {
        await seedResolved(34, 'RECTIFICACION');
        const key = KEY();
        const first = await execute(34, V(1), { key });
        const replay = await execute(34, V(1), { key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [202, 'true'],
        );
        expect(replay.body).toEqual(first.body);
        expect(await tables('ejecuciones_privacidad')).toBe(1);
        const other = await execute(34, V(2));
        expect(other.status).toBe(409);
      });

      it('oposición: restringe las finalidades y revoca las sesiones del titular', async () => {
        await seedResolved(35, 'OPOSICION', { purposes: ['ANALITICA'] });
        const r = await execute(35, V(1));
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(await tables('restricciones_tratamiento')).toBe(1);
        expect((await row(35)).estado).toBe('COMPLETADA');
      });

      it('cancelación: la cola es del rol de mantenimiento, así que 409 y nada cambia', async () => {
        await seedResolved(36, 'CANCELACION');
        const r = await execute(36, V(1));
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(
          await count(
            'SELECT count(*)::int AS n FROM control_sql.trabajos_eliminacion',
          ),
        ).toBe(0);
        expect((await row(36)).estado).toBe('RESUELTA');
        expect(await tables('comunicaciones_privacidad')).toBe(0);
        expect(
          (
            await one(
              'SELECT situacion_operativa AS s FROM criterika.cuentas WHERE id=$1',
              [PLAYER],
            )
          ).s,
        ).toBe('HABILITADA');
      });

      it('acceso: cierra con la constancia de entrega', async () => {
        await seedResolved(38, 'ACCESO');
        const r = await execute(38, V(1));
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body.estado).toBe('COMPLETADA');
        expect((await row(38)).estado).toBe('COMPLETADA');
      });

      it('no ejecuta una improcedente, una no resuelta, una versión vieja ni sin identidad reciente', async () => {
        await seedResolved(39, 'ACCESO', { resultado: 'IMPROCEDENTE' });
        await seedRequest(40, { estado: 'EN_REVISION', verified: true });
        await seedResolved(41, 'ACCESO');
        expect((await execute(39, V(1))).status).toBe(409);
        expect((await execute(40, V(1))).status).toBe(409);
        expect((await execute(41, V(3))).status).toBe(412);
        expect((await execute(41, undefined)).status).toBe(428);
        expect(
          (await execute(41, V(1), { body: { motivo: 'corto' } })).status,
        ).toBe(422);
        await confirmIdentity(adminSession, "now()-interval '10 minutes'");
        const r = await execute(41, V(1));
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(await tables('ejecuciones_privacidad')).toBe(0);
      });

      it('si falla la auditoría no se aplica la rectificación ni queda la clave', async () => {
        await seedResolved(42, 'RECTIFICACION');
        const keysBefore = await keys();
        const r = await failAudit(() => execute(42, V(1)));
        expect(r.status).toBeGreaterThanOrEqual(500);
        expect(await accountName()).toBe('Ana');
        expect((await row(42)).estado).toBe('RESUELTA');
        expect(await keys()).toBe(keysBefore);
      });

      describe('bloqueo justificado vigente', () => {
        const step = () =>
          one(
            `SELECT p.estado,p.vencimiento_en AS vence,p.reintentar_en AS reintento,p.completado_en AS hecho,p.evidencia_minima AS evidencia
               FROM criterika.pasos_ejecucion_privacidad p WHERE p.tipo='BLOQUEO_JUSTIFICADO'`,
          );
        const execution = () =>
          one(
            'SELECT estado,completada_en AS hecha FROM criterika.ejecuciones_privacidad',
          );

        it('aplica el efecto pero no declara concluida la obligación: queda EN_EJECUCION con el paso bloqueado', async () => {
          await seedResolved(60, 'RECTIFICACION', { hold: true });
          const r = await execute(60, V(1));
          expect(r.status, JSON.stringify(r.body)).toBe(202);
          expect(r.body).toMatchObject({
            estado: 'EN_PROCESO',
            completadaEn: null,
            pasosPendientes: ['BLOQUEO_JUSTIFICADO'],
          });
          expect(await accountName()).toBe('Ana María');
          const held = await row(60);
          expect(held.estado).toBe('EN_EJECUCION');
          const blocked = await step();
          expect(blocked.estado).toBe('BLOQUEADO');
          expect(blocked.hecho).toBeNull();
          expect(+blocked.vence).toBe(+blocked.reintento);
          expect(blocked.evidencia).toEqual({ aplica: true });
          expect((await execution()).hecha).toBeNull();
          const detail = await get(`/requests/${R(60)}`);
          expect(detail.body.completadaEn).toBeNull();
          const done = await one(
            `SELECT count(*)::int AS n FROM criterika.pasos_ejecucion_privacidad WHERE estado='COMPLETADO'`,
          );
          expect(done.n).toBe(4);
        });

        it('un reintento con otra clave mientras dura el bloqueo, 409, sin otro aviso ni cambio de versión', async () => {
          await seedResolved(61, 'OPOSICION', {
            hold: true,
            purposes: ['ANALITICA'],
          });
          expect((await execute(61, V(1))).status).toBe(202);
          const before = await row(61);
          const notices = await tables('comunicaciones_privacidad');
          const again = await execute(61, `"v${before.version}"`);
          expect([again.status, again.body.code]).toEqual([
            409,
            'STATE_CONFLICT',
          ]);
          expect(await tables('comunicaciones_privacidad')).toBe(notices);
          expect(await tables('restricciones_tratamiento')).toBe(1);
          expect((await row(61)).version).toBe(before.version);
        });

        it('al vencer el bloqueo, otra ejecución cierra el caso sin repetir el efecto ni el aviso', async () => {
          await seedResolved(62, 'RECTIFICACION', { hold: '4 seconds' });
          const first = await execute(62, V(1));
          expect(first.body.estado).toBe('EN_PROCESO');
          const held = await row(62);
          const notices = await tables('comunicaciones_privacidad');
          const name = await one(
            'SELECT version::int AS v FROM criterika.cuentas WHERE id=$1',
            [PLAYER],
          );
          await new Promise((resolve) => setTimeout(resolve, 4300));
          await confirmIdentity(adminSession, 'now()');
          const closed = await execute(62, `"v${held.version}"`);
          expect(closed.status, JSON.stringify(closed.body)).toBe(202);
          expect(closed.body).toMatchObject({
            estado: 'COMPLETADA',
            pasosPendientes: [],
          });
          expect(closed.body.completadaEn).not.toBeNull();
          expect((await row(62)).estado).toBe('COMPLETADA');
          const finished = await step();
          expect(finished.estado).toBe('COMPLETADO');
          expect(finished.evidencia).toEqual({ aplica: true });
          expect(await tables('comunicaciones_privacidad')).toBe(notices);
          expect(
            (
              await one(
                'SELECT version::int AS v FROM criterika.cuentas WHERE id=$1',
                [PLAYER],
              )
            ).v,
          ).toBe(name.v);
        });

        it('sin bloqueo el cierre es normal y el paso del bloqueo queda como no aplicable', async () => {
          await seedResolved(63, 'RECTIFICACION');
          const r = await execute(63, V(1));
          expect(r.body).toMatchObject({
            estado: 'COMPLETADA',
            pasosPendientes: [],
          });
          const finished = await step();
          expect([finished.estado, finished.evidencia]).toEqual([
            'COMPLETADO',
            { aplica: false },
          ]);
        });

        it('un bloqueo ya vencido al ejecutar se trata como inexistente', async () => {
          await seedResolved(64, 'RECTIFICACION', { hold: '1 seconds' });
          await new Promise((resolve) => setTimeout(resolve, 1300));
          const r = await execute(64, V(1));
          expect(r.body.estado).toBe('COMPLETADA');
          expect((await row(64)).estado).toBe('COMPLETADA');
          expect((await step()).evidencia).toEqual({ aplica: true });
        });

        it('si falla la auditoría durante un caso con bloqueo no queda cierre parcial ni clave', async () => {
          await seedResolved(65, 'RECTIFICACION', { hold: true });
          const keysBefore = await keys();
          const r = await failAudit(() => execute(65, V(1)));
          expect(r.status).toBeGreaterThanOrEqual(500);
          expect(await accountName()).toBe('Ana');
          expect((await row(65)).estado).toBe('RESUELTA');
          expect(await tables('ejecuciones_privacidad')).toBe(0);
          expect(await keys()).toBe(keysBefore);
        });

        it('una cancelación con bloqueo vigente no se ejecuta: el bloqueo protege la cuenta', async () => {
          await seedResolved(66, 'CANCELACION', { hold: true });
          const r = await execute(66, V(1));
          expect(r.status).toBe(409);
          expect((await row(66)).estado).toBe('RESUELTA');
          expect(await tables('comunicaciones_privacidad')).toBe(0);
        });
      });
    });

    describe('exportación del titular', () => {
      const exportCase = (n: number, token = adminToken) =>
        request(app.getHttpServer())
          .get(`${api}/requests/${R(n)}/export`)
          .set('Authorization', `Bearer ${token}`);

      it('entrega el reporte del titular acreditado, sin guardarlo, y deja constancia del acceso', async () => {
        await seedResolved(43, 'ACCESO');
        const before = await count(
          "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
        );
        const r = await exportCase(43);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.headers['content-disposition']).toMatch(
          /^attachment; filename="criterika-datos-\d{4}-\d{2}-\d{2}\.json"$/,
        );
        expect(r.body.versionFormato).toBe('1.0');
        expect(r.body.usuario.id).toBe(PLAYER);
        const after = await count(
          "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
        );
        expect(after).toBe(before + 1);
        const payloadLeak = await count(
          "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES' AND motivo LIKE '%ana.prueba%'",
        );
        expect(payloadLeak).toBe(0);
      });

      it('sin identidad acreditada, de otro tipo o inexistente: 403, 409 o 404, sin constancia de acceso', async () => {
        await seedResolved(44, 'ACCESO');
        await seed(
          `UPDATE criterika.solicitudes_privacidad SET identidad_verificada_en=NULL WHERE id='${R(44)}'`,
        );
        await seedResolved(45, 'RECTIFICACION');
        const accesses = () =>
          count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
          );
        const r44 = await exportCase(44);
        expect([r44.status, r44.body.code]).toEqual([
          403,
          'IDENTITY_NOT_VERIFIED',
        ]);
        expect((await exportCase(45)).status).toBe(409);
        expect((await exportCase(99)).status).toBe(404);
        expect(await accesses()).toBe(0);
      });

      it('sin confirmación de identidad reciente: 403 y sin constancia', async () => {
        await seedResolved(46, 'ACCESO');
        await confirmIdentity(adminSession, "now()-interval '10 minutes'");
        const r = await exportCase(46);
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES'",
          ),
        ).toBe(0);
      });
    });
  },
);
