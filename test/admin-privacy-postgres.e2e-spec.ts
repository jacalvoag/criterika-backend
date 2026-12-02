import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { SecurityMailProtection } from '../src/infrastructure/registration/security-mail-protection.js';
import { PostgresIntegralRetentionRepository } from '../src/modules/system/repositories/integral-retention.repository.js';
import { releaseExpiredHolds } from '../src/operations/privacy/privacy-cases.js';
import { PrivacyNoticeWorker } from '../src/infrastructure/registration/privacy-notice-worker.js';
import { SecurityMailWorker } from '../src/infrastructure/registration/security-mail-worker.js';
import { PostgresSecurityMailRepository } from '../src/modules/auth/repositories/security-mail.repository.js';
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
        DELETE FROM control_sql.avisos_privacidad; DELETE FROM control_sql.trabajos_eliminacion; DELETE FROM criterika.controles_eliminacion;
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
        UPDATE criterika.cuentas SET nombre='Ana',situacion_operativa='HABILITADA',correo_normalizado='ana.prueba@example.invalid',correo_presentacion='ana.prueba@example.invalid',correo_confirmado_en=now() WHERE id='${PLAYER}';
        DELETE FROM criterika.desafios_verificacion;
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
        "SELECT 1 FROM control_sql.migraciones WHERE version='0014'",
      );
      if (!migrated.rowCount)
        throw new Error('La prueba requiere la migración 0014 aplicada.');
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

      it('acceso: cierra con la constancia de entrega', async () => {
        await seedResolved(38, 'ACCESO');
        const r = await execute(38, V(1));
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body.estado).toBe('COMPLETADA');
        expect((await row(38)).estado).toBe('COMPLETADA');
      });

      it('no ejecuta una no resuelta, una versión vieja ni sin identidad reciente', async () => {
        await seedRequest(40, { estado: 'EN_REVISION', verified: true });
        await seedResolved(41, 'ACCESO');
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
      });

      describe('cierre de una resolución improcedente', () => {
        const rejected = (
          n: number,
          tipo = 'RECTIFICACION',
          o: { hold?: boolean; verified?: boolean } = {},
        ) =>
          seedResolved(n, tipo, {
            resultado: 'IMPROCEDENTE',
            hold: o.hold,
          }).then(() =>
            o.verified === false
              ? seed(
                  `UPDATE criterika.solicitudes_privacidad SET identidad_verificada_en=NULL WHERE id='${R(n)}'`,
                )
              : undefined,
          );
        const effects = async () => ({
          ejecuciones: await tables('ejecuciones_privacidad'),
          restricciones: await tables('restricciones_tratamiento'),
          trabajos: await count(
            'SELECT count(*)::int AS n FROM control_sql.trabajos_eliminacion',
          ),
          nombre: await accountName(),
        });

        it('cierra con la constancia de notificación y sin efectos sobre la cuenta ni ejecución', async () => {
          await rejected(70, 'CANCELACION');
          const before = await effects();
          const r = await execute(70, V(1), {
            body: { motivo: 'Notificada por el canal verificado, ref. 123.' },
          });
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          expect(r.body).toMatchObject({
            id: R(70),
            estado: 'COMPLETADA',
            resolucion: { resultado: 'IMPROCEDENTE' },
          });
          expect(r.body.completadaEn).not.toBeNull();
          expect(r.body.ejecuciones).toEqual([]);
          expect(await effects()).toEqual(before);
          const stored = await one(
            `SELECT estado,notificada_resolucion_en AS notificada,limite_ejecucion_en AS limite
               FROM criterika.solicitudes_privacidad WHERE id=$1`,
            [R(70)],
          );
          expect(stored.estado).toBe('COMPLETADA');
          expect(stored.notificada).not.toBeNull();
          expect(stored.limite).toBeNull();
          const notice = await one(
            'SELECT mensaje_privado,notificada_en FROM criterika.comunicaciones_privacidad WHERE solicitud_id=$1',
            [R(70)],
          );
          expect(notice.mensaje_privado).toBe(
            'Notificada por el canal verificado, ref. 123.',
          );
          expect(notice.notificada_en).not.toBeNull();
        });

        it('no exige la identidad del titular, porque cerrar no revela nada', async () => {
          await rejected(71, 'ACCESO', { verified: false });
          const r = await execute(71, V(1));
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          expect((await row(71)).estado).toBe('COMPLETADA');
        });

        it('la misma clave repite la respuesta; otra clave sobre el caso cerrado no añade avisos', async () => {
          await rejected(72);
          const key = KEY();
          const first = await execute(72, V(1), { key });
          const replay = await execute(72, V(1), { key });
          expect([
            replay.status,
            replay.headers['idempotency-replayed'],
          ]).toEqual([200, 'true']);
          expect(replay.body).toEqual(first.body);
          const closed = await row(72);
          const other = await execute(72, `"v${closed.version}"`);
          expect([other.status, other.body.code]).toEqual([
            409,
            'STATE_CONFLICT',
          ]);
          expect(await tables('comunicaciones_privacidad')).toBe(1);
          expect((await row(72)).version).toBe(closed.version);
        });

        it('con un bloqueo cierra el caso y el bloqueo sigue protegiendo los datos conservados', async () => {
          await rejected(73, 'CANCELACION', { hold: true });
          const r = await execute(73, V(1));
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          expect(r.body.resolucion.bloqueoHasta).not.toBeNull();
          const kept = await one(
            'SELECT bloqueo_hasta>now() AS vigente FROM criterika.resoluciones_privacidad WHERE solicitud_id=$1',
            [R(73)],
          );
          expect(kept.vigente).toBe(true);
          expect(await tables('ejecuciones_privacidad')).toBe(0);
        });

        it('un expediente sin resolver, versión vieja o identidad reciente vencida no se cierra', async () => {
          await seedRequest(74, { estado: 'EN_REVISION', verified: true });
          await rejected(75);
          expect((await execute(74, V(1))).status).toBe(409);
          expect((await execute(75, V(3))).status).toBe(412);
          expect((await execute(75, undefined)).status).toBe(428);
          await confirmIdentity(adminSession, "now()-interval '10 minutes'");
          const stale = await execute(75, V(1));
          expect([stale.status, stale.body.code]).toEqual([
            403,
            'REAUTHENTICATION_REQUIRED',
          ]);
          expect((await row(75)).estado).toBe('RESUELTA');
          expect(await tables('comunicaciones_privacidad')).toBe(0);
        });

        it('si falla la auditoría no queda cierre parcial, aviso ni clave', async () => {
          await rejected(76);
          const keysBefore = await keys();
          const r = await failAudit(() => execute(76, V(1)));
          expect(r.status).toBeGreaterThanOrEqual(500);
          expect((await row(76)).estado).toBe('RESUELTA');
          expect(await tables('comunicaciones_privacidad')).toBe(0);
          expect(await keys()).toBe(keysBefore);
        });

        it('el motivo es obligatorio: sin evidencia mínima no se cierra', async () => {
          await rejected(77);
          const r = await execute(77, V(1), { body: { motivo: 'corto' } });
          expect(r.status).toBe(422);
          expect((await row(77)).estado).toBe('RESUELTA');
        });
      });
    });

    describe('cancelación por HTTP con privilegios mínimos', () => {
      const jobs = () =>
        count(
          'SELECT count(*)::int AS n FROM control_sql.trabajos_eliminacion',
        );
      const account = () =>
        one(
          `SELECT situacion_operativa AS situacion,
                  (SELECT count(*)::int FROM criterika.sesiones s WHERE s.cuenta_id=c.id AND s.revocada_en IS NULL) AS vivas
             FROM criterika.cuentas c WHERE c.id=$1`,
          [PLAYER],
        );
      const liveSession = () =>
        seed(`INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
              VALUES ('${randomUUID()}','${PLAYER}',decode(repeat('05',32),'hex'),now()-interval '1 minute',now()+interval '1 hour')`);

      it('encola solo el borrado: restringe la cuenta, revoca sesiones, deja EN_EJECUCION y responde 202', async () => {
        await seedResolved(36, 'CANCELACION');
        await liveSession();
        const r = await execute(36, V(1));
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body).toMatchObject({
          solicitudId: R(36),
          estado: 'EN_PROCESO',
          completadaEn: null,
        });
        expect(r.body.pasosPendientes).toContain('DATOS_OPERATIVOS');
        expect((await row(36)).estado).toBe('EN_EJECUCION');
        expect(await account()).toEqual({
          situacion: 'CANCELACION_EN_PROCESO',
          vivas: 0,
        });
        const queued = await one(
          'SELECT solicitud_id,cuenta_id,fase,completada_en FROM control_sql.trabajos_eliminacion',
        );
        expect(queued).toEqual({
          solicitud_id: R(36),
          cuenta_id: PLAYER,
          fase: 'REGISTRO',
          completada_en: null,
        });
        expect(await tables('comunicaciones_privacidad')).toBe(1);
        // Nothing was erased by the API: the account is still there.
        expect(await accountName()).toBe('Ana');
      });

      it('el reintento con la misma clave repite la respuesta y otra clave no duplica el trabajo', async () => {
        await seedResolved(37, 'CANCELACION');
        const key = KEY();
        const first = await execute(37, V(1), { key });
        const replay = await execute(37, V(1), { key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [202, 'true'],
        );
        expect(replay.body).toEqual(first.body);
        const after = await row(37);
        const other = await execute(37, `"v${after.version}"`);
        expect([other.status, other.body.code]).toEqual([
          409,
          'STATE_CONFLICT',
        ]);
        expect(await jobs()).toBe(1);
        expect(await tables('ejecuciones_privacidad')).toBe(1);
        expect(await tables('comunicaciones_privacidad')).toBe(1);
      });

      it('dos ejecuciones simultáneas: una encola y la otra se rechaza, con un solo trabajo', async () => {
        await seedResolved(47, 'CANCELACION');
        const results = await Promise.all([
          execute(47, V(1)),
          execute(47, V(1)),
        ]);
        const statuses = results.map((r) => r.status).sort();
        expect(statuses[0]).toBe(202);
        expect([409, 412]).toContain(statuses[1]);
        expect(await jobs()).toBe(1);
        expect(await tables('comunicaciones_privacidad')).toBe(1);
      });

      it('con un bloqueo justificado vigente la cuenta no se toca ni se encola nada', async () => {
        await seedResolved(66, 'CANCELACION', { hold: true });
        const r = await execute(66, V(1));
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(await jobs()).toBe(0);
        expect((await row(66)).estado).toBe('RESUELTA');
        expect(await tables('comunicaciones_privacidad')).toBe(0);
        expect(await tables('ejecuciones_privacidad')).toBe(0);
        expect((await account()).situacion).toBe('HABILITADA');
      });

      it('si falla la auditoría no queda trabajo, restricción ni clave', async () => {
        await seedResolved(48, 'CANCELACION');
        await liveSession();
        const alive = (await account()).vivas;
        expect(alive).toBeGreaterThan(0);
        const keysBefore = await keys();
        const r = await failAudit(() => execute(48, V(1)));
        expect(r.status).toBeGreaterThanOrEqual(500);
        expect(await jobs()).toBe(0);
        expect(await account()).toEqual({
          situacion: 'HABILITADA',
          vivas: alive,
        });
        expect((await row(48)).estado).toBe('RESUELTA');
        expect(await tables('controles_eliminacion')).toBe(0);
        expect(await keys()).toBe(keysBefore);
      });

      it('sin identidad reciente, versión vieja o expediente de otro tipo no se encola', async () => {
        await seedResolved(49, 'CANCELACION');
        await seedResolved(51, 'RECTIFICACION');
        expect((await execute(49, V(3))).status).toBe(412);
        await confirmIdentity(adminSession, "now()-interval '10 minutes'");
        const stale = await execute(49, V(1));
        expect([stale.status, stale.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(await jobs()).toBe(0);
        await confirmIdentity();
        const r = await execute(51, V(1));
        expect(r.status).toBe(202);
        expect(await jobs()).toBe(0);
      });

      describe('con el rol de aplicación', () => {
        let app: Pool;
        const context = async (
          client: import('pg').PoolClient,
          actor: string | null,
          motivo = 'Operación de prueba autorizada.',
        ) => {
          await client.query(
            "SELECT set_config('criterika.actor_tipo',$1,true)",
            [actor ? 'ADMINISTRADOR' : ''],
          );
          await client.query(
            "SELECT set_config('criterika.actor_id',$1,true)",
            [actor ?? ''],
          );
          await client.query("SELECT set_config('criterika.motivo',$1,true)", [
            motivo,
          ]);
          await client.query(
            "SELECT set_config('criterika.request_id',$1,true)",
            [randomUUID()],
          );
        };
        const call = async (
          n: number,
          o: { actor?: string | null; motivo?: string } = {},
        ) => {
          const client = await app.connect();
          try {
            await client.query('BEGIN');
            await context(
              client,
              o.actor === undefined ? ADMIN : o.actor,
              o.motivo,
            );
            const result = await client.query(
              'SELECT criterika.encolar_eliminacion_cuenta($1::uuid) AS id',
              [R(n)],
            );
            await client.query('COMMIT');
            return { id: result.rows[0].id as string };
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            return { code: (error as { code?: string }).code ?? 'ERR' };
          } finally {
            client.release();
          }
        };
        // Leaves the account as the API prepares it before it calls the function.
        const restrict = (live = false) =>
          seed(`UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id='${PLAYER}';
                INSERT INTO criterika.controles_eliminacion(id,sujeto_tecnico_id,clave_control_externo,registrado_en)
                  VALUES ('${id(0x9100)}','${PLAYER}','${id(0x9100)}',now());
                ${live ? '' : `UPDATE criterika.sesiones SET revocada_en=now() WHERE cuenta_id='${PLAYER}' AND revocada_en IS NULL;`}`);

        beforeAll(() => {
          app = new Pool({
            connectionString: process.env['PERSISTENCE_TEST_URL'],
            max: 2,
          });
        });
        afterAll(async () => {
          await app?.end();
        });

        it('no tiene ningún privilegio sobre la cola ni puede escribirla directamente', async () => {
          const user = (await app.query('SELECT current_user AS u')).rows[0].u;
          for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
            const { rows } = await operator.query(
              'SELECT has_table_privilege($1,$2,$3) AS allowed',
              [user, 'control_sql.trabajos_eliminacion', privilege],
            );
            expect([privilege, rows[0].allowed]).toEqual([privilege, false]);
          }
          const client = await app.connect();
          try {
            await client.query('BEGIN');
            await expect(
              client.query(
                `INSERT INTO control_sql.trabajos_eliminacion(cuenta_id,control_id,creada_en) VALUES ($1,$2,now())`,
                [PLAYER, randomUUID()],
              ),
            ).rejects.toMatchObject({ code: '42501' });
          } finally {
            await client.query('ROLLBACK').catch(() => undefined);
            client.release();
          }
          expect(await jobs()).toBe(0);
        });

        it('la función solo la ejecuta la aplicación: ni PUBLIC ni mantenimiento', async () => {
          const { rows } = await operator.query(
            `SELECT p.prosecdef,pg_get_userbyid(p.proowner) AS owner,p.proconfig,
                    has_function_privilege('public','criterika.encolar_eliminacion_cuenta(uuid)','EXECUTE') AS publico,
                    has_function_privilege('criterika_app','criterika.encolar_eliminacion_cuenta(uuid)','EXECUTE') AS app,
                    has_function_privilege('criterika_maintenance','criterika.encolar_eliminacion_cuenta(uuid)','EXECUTE') AS mantenimiento
               FROM pg_proc p WHERE p.proname='encolar_eliminacion_cuenta'`,
          );
          expect(rows[0]).toMatchObject({
            prosecdef: true,
            owner: 'criterika_owner',
            publico: false,
            app: true,
            mantenimiento: false,
          });
          expect(rows[0].proconfig).toEqual([
            'search_path=pg_catalog, pg_temp',
          ]);
        });

        it('sin contexto administrativo, con actor fabricado o sin motivo se rechaza', async () => {
          await seedResolved(52, 'CANCELACION');
          await restrict();
          expect(await call(52, { actor: null })).toEqual({ code: '42501' });
          expect(await call(52, { actor: randomUUID() })).toEqual({
            code: '42501',
          });
          expect(await call(52, { actor: PLAYER })).toEqual({ code: '42501' });
          expect(await call(52, { motivo: 'corto' })).toEqual({
            code: '22023',
          });
          expect(await jobs()).toBe(0);
        });

        it('rechaza un expediente ajeno, de otro tipo, sin resolver, sin identidad o inexistente', async () => {
          await restrict();
          await seedResolved(53, 'RECTIFICACION');
          await seedRequest(54, {
            tipo: 'CANCELACION',
            estado: 'EN_REVISION',
            verified: true,
          });
          await seedResolved(55, 'CANCELACION', { resultado: 'IMPROCEDENTE' });
          await seedResolved(56, 'CANCELACION');
          await seed(
            `UPDATE criterika.solicitudes_privacidad SET identidad_verificada_en=NULL WHERE id='${R(56)}'`,
          );
          await seedRequest(57, {
            tipo: 'CANCELACION',
            estado: 'RESUELTA',
            verified: true,
            player: null,
          });
          for (const n of [53, 54, 55, 56, 57, 99])
            expect([n, await call(n)]).toEqual([n, { code: '55000' }]);
          expect(await jobs()).toBe(0);
        });

        it('rechaza si la cuenta no está restringida, conserva sesiones vivas o hay un bloqueo vigente', async () => {
          await seedResolved(58, 'CANCELACION');
          expect(await call(58)).toEqual({ code: '55000' });
          await liveSession();
          await restrict(true);
          expect(await call(58)).toEqual({ code: '55000' });
          await seedResolved(59, 'CANCELACION', { hold: true });
          await seed(
            `UPDATE criterika.sesiones SET revocada_en=now() WHERE cuenta_id='${PLAYER}'`,
          );
          expect(await call(59)).toEqual({ code: '55000' });
          expect(await jobs()).toBe(0);
        });

        it('encola una sola vez, repite sin duplicar y rechaza otra solicitud de la misma cuenta', async () => {
          await seedResolved(67, 'CANCELACION');
          await seedResolved(68, 'CANCELACION');
          await restrict();
          const first = await call(67);
          expect(first).toEqual({ id: expect.any(String) });
          expect(await call(67)).toEqual(first);
          expect(await jobs()).toBe(1);
          expect(await call(68)).toEqual({ code: '55000' });
          expect(await jobs()).toBe(1);
        });

        it('una llamada sin confirmar no deja el trabajo', async () => {
          await seedResolved(69, 'CANCELACION');
          await restrict();
          const client = await app.connect();
          try {
            await client.query('BEGIN');
            await context(client, ADMIN);
            await client.query(
              'SELECT criterika.encolar_eliminacion_cuenta($1::uuid)',
              [R(69)],
            );
            await client.query('ROLLBACK');
          } finally {
            client.release();
          }
          expect(await jobs()).toBe(0);
        });
      });
    });

    describe('rectificación de correo con confirmación del nuevo destino', () => {
      const NEW = 'nuevo.correo@example.invalid';
      const rect = [
        { campo: 'nombre', valor: 'Ana María' },
        { campo: 'correo', valor: NEW },
      ];
      const confirmRoute = '/api/v1/privacy/email-confirmations';
      const confirmEmail = (token: string, key = KEY()) =>
        request(app.getHttpServer())
          .post(confirmRoute)
          .set('Idempotency-Key', key)
          .send({ token });
      const challenge = (n: number) =>
        one(
          `SELECT id,estado_envio AS envio,usado_en AS usado,intentos_fallidos::int AS intentos,expira_en AS expira,
                  mensaje_envio_cifrado AS sellado,correo_destino AS destino,desafio_padre_id AS padre
             FROM criterika.desafios_verificacion WHERE solicitud_privacidad_id=$1 AND finalidad='RECTIFICACION_CORREO'
            ORDER BY creado_en DESC,id DESC LIMIT 1`,
          [R(n)],
        );
      const tokenOf = async (n: number) => {
        const c = await challenge(n);
        return (
          app
            .get(SecurityMailProtection)
            .recoverMail(c.id, c.sellado) as unknown as { token: string }
        ).token;
      };
      const accountMail = () =>
        one(
          `SELECT correo_normalizado AS correo,correo_confirmado_en AS confirmado,version::int AS version FROM criterika.cuentas WHERE id=$1`,
          [PLAYER],
        );
      const prepared = async (n: number) => {
        await seedResolved(n, 'RECTIFICACION', { rect });
        return execute(n, V(1));
      };
      const sessions = () =>
        count(
          'SELECT count(*)::int AS n FROM criterika.sesiones WHERE cuenta_id=$1 AND revocada_en IS NULL',
          [PLAYER],
        );

      it('la resolución acepta el correo solicitado y rechaza uno inválido, no solicitado u ocupado', async () => {
        await seedRequest(80, {
          estado: 'EN_REVISION',
          verified: true,
          rect: [{ campo: 'correo', valor: NEW }],
        });
        const bad = await resolution(80, V(1), {
          rectificacionesAprobadas: [{ campo: 'CORREO', valor: 'sin-arroba' }],
        });
        expect(bad.status).toBe(422);
        const other = await resolution(80, V(1), {
          rectificacionesAprobadas: [
            { campo: 'CORREO', valor: 'otro@example.invalid' },
          ],
        });
        expect(other.body.errors[0].code).toBe('CORRECTION_NOT_REQUESTED');
        await seed(`INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
          VALUES ('${id(0x9200)}','JUGADOR','${NEW}','${NEW}','$argon2id$ficticio','Otra','Persona','2000-01-01',now());
          INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ('${id(0x9200)}')`);
        const taken = await resolution(80, V(1), {
          rectificacionesAprobadas: [{ campo: 'CORREO', valor: NEW }],
        });
        expect([taken.status, taken.body.errors[0].code]).toEqual([
          422,
          'EMAIL_IN_USE',
        ]);
        await seed(
          `DELETE FROM criterika.estados_jugador WHERE cuenta_id='${id(0x9200)}'; DELETE FROM criterika.cuentas WHERE id='${id(0x9200)}'`,
        );
        const ok = await resolution(80, V(1), {
          rectificacionesAprobadas: [{ campo: 'CORREO', valor: NEW }],
        });
        expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      });

      it('ejecutar no cambia el correo: aplica lo demás, deja el paso pendiente y emite el token al nuevo destino', async () => {
        const r = await prepared(81);
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body).toMatchObject({
          estado: 'EN_PROCESO',
          completadaEn: null,
          pasosPendientes: ['DATOS_OPERATIVOS'],
        });
        expect(await accountName()).toBe('Ana María');
        const mail = await accountMail();
        expect(mail.correo).toBe('ana.prueba@example.invalid');
        expect((await row(81)).estado).toBe('EN_EJECUCION');
        const c = await challenge(81);
        expect([c.destino, c.envio, c.usado, c.intentos]).toEqual([
          NEW,
          'PENDIENTE',
          null,
          0,
        ]);
        expect(+c.expira - Date.now()).toBeGreaterThan(9 * 60_000);
        expect(+c.expira - Date.now()).toBeLessThanOrEqual(10 * 60_000);
        expect(c.sellado).not.toBeNull();
        // The audit trail never holds the token.
        expect(
          await count(
            `SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE motivo LIKE '%' || $1 || '%' OR cambios_permitidos::text LIKE '%' || $1 || '%'`,
            [await tokenOf(81)],
          ),
        ).toBe(0);
      });

      it('el token confirma una vez: cambia el correo, revoca sesiones y cierra el caso', async () => {
        await prepared(82);
        await seed(`INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
          VALUES ('${randomUUID()}','${PLAYER}',decode(repeat('06',32),'hex'),now()-interval '1 minute',now()+interval '1 hour')`);
        const sessionsBefore = await sessions();
        expect(sessionsBefore).toBeGreaterThan(0);
        const token = await tokenOf(82);
        const key = KEY();
        const done = await confirmEmail(token, key);
        expect(done.status, JSON.stringify(done.body)).toBe(204);
        const mail = await accountMail();
        expect(mail.correo).toBe(NEW);
        expect(mail.confirmado).not.toBeNull();
        expect(await sessions()).toBe(0);
        expect((await row(82)).estado).toBe('COMPLETADA');
        const used = await challenge(82);
        expect(used.usado).not.toBeNull();
        expect(used.sellado).toBeNull();
        // A lost response: the same key repeats it without another effect.
        const version = mail.version;
        const replay = await confirmEmail(token, key);
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [204, 'true'],
        );
        expect((await accountMail()).version).toBe(version);
        // Another key with the used token is the same generic failure.
        const again = await confirmEmail(token);
        expect([again.status, again.body.code]).toEqual([401, 'CODE_INVALID']);
        const audit = await one(
          `SELECT actor_tipo,administrador_id,accion,motivo,cambios_permitidos::text AS cambios,
                  (SELECT count(*)::int FROM criterika.auditoria_sujetos s WHERE s.evento_id=e.id AND s.cuenta_id=$1) AS sujeto
             FROM criterika.eventos_auditoria e WHERE accion='CONFIRMACION_CORREO'`,
          [PLAYER],
        );
        expect([audit.actor_tipo, audit.administrador_id]).toEqual([
          'SISTEMA',
          null,
        ]);
        expect(audit.sujeto).toBe(1);
        expect(audit.motivo).toContain(R(82));
        expect(audit.motivo).toContain(ADMIN);
        // Neither the old nor the new address, nor the token, is in the trail.
        expect(audit.motivo + audit.cambios).not.toContain('example.invalid');
        expect(audit.motivo + audit.cambios).not.toContain(token);
      });

      it('un token incorrecto cuenta como intento y al quinto invalida el desafío', async () => {
        await prepared(83);
        const good = await tokenOf(83);
        const c = await challenge(83);
        const wrong = `${c.id}.${'A'.repeat(43)}`;
        for (let i = 1; i <= 5; i++) {
          const r = await confirmEmail(wrong);
          expect([r.status, r.body.code]).toEqual([401, 'CODE_INVALID']);
          expect((await challenge(83)).intentos).toBe(i);
        }
        expect((await confirmEmail(good)).status).toBe(401);
        expect((await accountMail()).correo).toBe('ana.prueba@example.invalid');
        for (const token of ['x'.repeat(31), 'x'.repeat(4097), `${id(1)}.zz`]) {
          const r = await confirmEmail(token);
          expect(r.status).toBeGreaterThanOrEqual(400);
        }
      });

      it('un token vencido no cambia nada', async () => {
        await prepared(84);
        const token = await tokenOf(84);
        await seed(
          `UPDATE criterika.desafios_verificacion SET expira_en=now()-interval '1 second' WHERE solicitud_privacidad_id='${R(84)}'`,
        );
        const r = await confirmEmail(token);
        expect([r.status, r.body.code]).toEqual([401, 'CODE_INVALID']);
        expect((await accountMail()).correo).toBe('ana.prueba@example.invalid');
        expect((await row(84)).estado).toBe('EN_EJECUCION');
      });

      it('un token que vence mientras espera el bloqueo de su fila se trata como vencido', async () => {
        await prepared(85);
        const token = await tokenOf(85);
        await seed(
          `UPDATE criterika.desafios_verificacion SET expira_en=now()+interval '1500 milliseconds' WHERE solicitud_privacidad_id='${R(85)}'`,
        );
        const blocker = await operator.connect();
        try {
          await blocker.query('BEGIN');
          await blocker.query(
            `SELECT 1 FROM criterika.desafios_verificacion WHERE solicitud_privacidad_id=$1 FOR UPDATE`,
            [R(85)],
          );
          // superagent only sends on then(): start the request now, not after the lock is released.
          const pending = confirmEmail(token).then((r) => r);
          await new Promise((resolve) => setTimeout(resolve, 2000));
          await blocker.query('COMMIT');
          const r = await pending;
          expect([r.status, r.body.code]).toEqual([401, 'CODE_INVALID']);
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          blocker.release();
        }
        expect((await accountMail()).correo).toBe('ana.prueba@example.invalid');
      });

      it('un token que vence mientras espera la fila de la cuenta se trata como vencido y no cambia nada', async () => {
        await prepared(102);
        const token = await tokenOf(102);
        await seed(
          `UPDATE criterika.desafios_verificacion SET expira_en=now()+interval '2 seconds' WHERE solicitud_privacidad_id='${R(102)}'`,
        );
        const before = await accountMail();
        const blocker = await operator.connect();
        try {
          await blocker.query('BEGIN');
          // Only the account is locked: the challenge stays free.
          await blocker.query(
            `SELECT 1 FROM criterika.cuentas WHERE id=$1 FOR UPDATE`,
            [PLAYER],
          );
          // superagent only sends on then(): start the request now, not after the lock is released.
          const pending = confirmEmail(token).then((r) => r);
          await new Promise((resolve) => setTimeout(resolve, 2800));
          await new Promise((resolve) => setTimeout(resolve, 1800));
          await blocker.query('COMMIT');
          const r = await pending;
          expect([r.status, r.body.code]).toEqual([401, 'CODE_INVALID']);
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          blocker.release();
        }
        expect(await accountMail()).toEqual(before);
        const c = await challenge(102);
        expect([c.usado, c.intentos]).toEqual([null, 0]);
        expect(c.sellado).not.toBeNull();
        expect((await row(102)).estado).toBe('EN_EJECUCION');
      });

      describe('limpieza de desafíos y efecto pendiente', () => {
        // Maintenance runs with its own login, as the real retention task does.
        let maintenance: Pool;
        beforeAll(() => {
          const url = process.env['PERSISTENCE_TEST_MAINTENANCE_URL'];
          if (!url)
            throw new Error('Definir PERSISTENCE_TEST_MAINTENANCE_URL.');
          maintenance = new Pool({ connectionString: url, max: 2 });
        });
        afterAll(async () => {
          await maintenance?.end();
        });
        const purge = () =>
          new TransactionRunner(maintenance).run(
            {
              tipo: 'MANTENIMIENTO',
              requestId: randomUUID(),
              motivo: 'Retención integral por categoría.',
            },
            (tx) =>
              new PostgresIntegralRetentionRepository().purgeArcoChallenges(
                tx,
                new Date(),
                100,
              ),
          );
        const expireLongAgo = (n: number) =>
          seed(
            `UPDATE criterika.desafios_verificacion SET creado_en=now()-interval '5 hours',expira_en=now()-interval '3 hours' WHERE solicitud_privacidad_id='${R(n)}'`,
          );
        const liveSession = () =>
          seed(`INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
            VALUES ('${randomUUID()}','${PLAYER}',decode(repeat('07',32),'hex'),now()-interval '1 minute',now()+interval '1 hour')`);

        it('tras vencer el token y ejecutar la limpieza real, otra ejecución reemite y la confirmación cierra el caso', async () => {
          await prepared(100);
          await expireLongAgo(100);
          expect(await purge()).toBe(1);
          expect(await challenge(100)).toBeUndefined();
          // Nothing proves the address was confirmed: the case is still open.
          expect((await row(100)).estado).toBe('EN_EJECUCION');
          expect((await accountMail()).correo).toBe(
            'ana.prueba@example.invalid',
          );
          await liveSession();
          const again = await execute(100, V((await row(100)).version));
          expect(again.status, JSON.stringify(again.body)).toBe(202);
          expect(again.body.pasosPendientes).toEqual(['DATOS_OPERATIVOS']);
          expect((await challenge(100)).sellado).not.toBeNull();
          const done = await confirmEmail(await tokenOf(100));
          expect(done.status, JSON.stringify(done.body)).toBe(204);
          expect((await accountMail()).correo).toBe(NEW);
          expect(await sessions()).toBe(0);
          expect((await row(100)).estado).toBe('COMPLETADA');
        });

        it('revision independiente: un correo confirmado en A no vuelve a quedar pendiente tras confirmar B', async () => {
          const firstAddress = 'primero.revision@example.invalid';
          const secondAddress = 'segundo.revision@example.invalid';
          await seedResolved(110, 'RECTIFICACION', {
            rect: [{ campo: 'correo', valor: firstAddress }],
            hold: true,
          });
          const a = await execute(110, V(1));
          expect(a.status, JSON.stringify(a.body)).toBe(202);
          expect((await confirmEmail(await tokenOf(110))).status).toBe(204);
          expect((await accountMail()).correo).toBe(firstAddress);
          expect((await row(110)).estado).toBe('EN_EJECUCION');
          const operationalStep = () =>
            one(
              `SELECT p.estado,p.completado_en FROM criterika.pasos_ejecucion_privacidad p
             JOIN criterika.ejecuciones_privacidad e ON e.id=p.ejecucion_id
             WHERE e.solicitud_id=$1 AND p.tipo='DATOS_OPERATIVOS'`,
              [R(110)],
            );
          expect((await operationalStep()).estado).toBe('COMPLETADO');
          await seedResolved(111, 'RECTIFICACION', {
            rect: [{ campo: 'correo', valor: secondAddress }],
          });
          const b = await execute(111, V(1));
          expect(b.status, JSON.stringify(b.body)).toBe(202);
          expect((await confirmEmail(await tokenOf(111))).status).toBe(204);
          expect((await row(111)).estado).toBe('COMPLETADA');
          expect((await accountMail()).correo).toBe(secondAddress);
          await seed(`UPDATE criterika.desafios_verificacion
            SET creado_en=now()-interval '5 hours',expira_en=now()-interval '4 hours',usado_en=now()-interval '3 hours'
            WHERE solicitud_privacidad_id='${R(110)}';
            UPDATE criterika.resoluciones_privacidad SET bloqueo_hasta=now()-interval '2 hours'
            WHERE solicitud_id='${R(110)}'`);
          expect(await purge()).toBe(1);
          expect(await challenge(110)).toBeUndefined();
          const resumed = await execute(110, V((await row(110)).version));
          const result = {
            status: resumed.status,
            requestState: (await row(110)).estado,
            pendingSteps: resumed.body.pasosPendientes,
            operationalStep: (await operationalStep()).estado,
            accountEmail: (await accountMail()).correo,
            reissuedForA: Boolean(await challenge(110)),
          };
          console.log('REVISION_DOS_EXPEDIENTES', JSON.stringify(result));
          expect(result).toMatchObject({
            status: 202,
            requestState: 'COMPLETADA',
            pendingSteps: [],
            operationalStep: 'COMPLETADO',
            accountEmail: secondAddress,
            reissuedForA: false,
          });
        });

        it('con bloqueo, su vencimiento no cierra el caso sin confirmar el correo', async () => {
          await seedResolved(101, 'RECTIFICACION', { rect, hold: true });
          const first = await execute(101, V(1));
          expect(first.status, JSON.stringify(first.body)).toBe(202);
          expect((await row(101)).estado).toBe('EN_EJECUCION');
          // The hold lapses and the unused token is cleaned up with it.
          await seed(
            `UPDATE criterika.resoluciones_privacidad SET bloqueo_hasta=now()-interval '2 hours' WHERE solicitud_id='${R(101)}'`,
          );
          await expireLongAgo(101);
          expect(await purge()).toBe(1);
          const released = await new TransactionRunner(maintenance).run(
            {
              tipo: 'MANTENIMIENTO',
              requestId: randomUUID(),
              motivo: 'Liberar bloqueos vencidos.',
            },
            (tx) => releaseExpiredHolds(tx, new Date(), R(101)),
          );
          expect(released).toEqual([]);
          expect((await row(101)).estado).toBe('EN_EJECUCION');
          const again = await execute(101, V((await row(101)).version));
          expect(again.status, JSON.stringify(again.body)).toBe(202);
          expect((await row(101)).estado).toBe('EN_EJECUCION');
          expect((await accountMail()).correo).toBe(
            'ana.prueba@example.invalid',
          );
          const done = await confirmEmail(await tokenOf(101));
          expect(done.status, JSON.stringify(done.body)).toBe(204);
          expect((await accountMail()).correo).toBe(NEW);
          expect((await row(101)).estado).toBe('COMPLETADA');
        });
      });

      it('si otra cuenta ocupó el destino, 409 y no cambia nada ni se consume el token', async () => {
        await prepared(86);
        const token = await tokenOf(86);
        await seed(`INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
          VALUES ('${id(0x9201)}','JUGADOR','${NEW}','${NEW}','$argon2id$ficticio','Otra','Persona','2000-01-01',now());
          INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ('${id(0x9201)}')`);
        const r = await confirmEmail(token);
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect((await accountMail()).correo).toBe('ana.prueba@example.invalid');
        expect((await challenge(86)).usado).toBeNull();
        expect((await row(86)).estado).toBe('EN_EJECUCION');
        await seed(
          `DELETE FROM criterika.estados_jugador WHERE cuenta_id='${id(0x9201)}'; DELETE FROM criterika.cuentas WHERE id='${id(0x9201)}'`,
        );
      });

      it('dos confirmaciones simultáneas: una aplica el cambio y la otra falla sin efecto doble', async () => {
        await prepared(87);
        const token = await tokenOf(87);
        const results = await Promise.all([
          confirmEmail(token),
          confirmEmail(token),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([204, 401]);
        expect((await accountMail()).correo).toBe(NEW);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='CONFIRMACION_CORREO'",
          ),
        ).toBe(1);
      });

      it('si falla la auditoría la confirmación no deja cambio ni token usado ni clave', async () => {
        await prepared(88);
        const token = await tokenOf(88);
        const keysBefore = await keys();
        const r = await failAudit(() => confirmEmail(token));
        expect(r.status).toBeGreaterThanOrEqual(500);
        expect((await accountMail()).correo).toBe('ana.prueba@example.invalid');
        expect((await challenge(88)).usado).toBeNull();
        expect((await row(88)).estado).toBe('EN_EJECUCION');
        expect(await keys()).toBe(keysBefore);
        expect((await confirmEmail(token)).status).toBe(204);
      });

      it('con el token vigente repetir la ejecución es 409; vencido, emite otro y anula el anterior', async () => {
        await prepared(89);
        const first = await challenge(89);
        const version = (await row(89)).version;
        const stillValid = await execute(89, `"v${version}"`);
        expect([stillValid.status, stillValid.body.code]).toEqual([
          409,
          'STATE_CONFLICT',
        ]);
        const oldToken = await tokenOf(89);
        await seed(
          `UPDATE criterika.desafios_verificacion SET expira_en=now()-interval '1 second' WHERE id='${first.id}'`,
        );
        const reissued = await execute(89, `"v${version}"`);
        expect(reissued.status, JSON.stringify(reissued.body)).toBe(202);
        const second = await challenge(89);
        expect(second.id).not.toBe(first.id);
        expect(second.padre).toBe(first.id);
        expect((await confirmEmail(oldToken)).status).toBe(401);
        const fresh = await tokenOf(89);
        expect((await confirmEmail(fresh)).status).toBe(204);
        expect((await row(89)).estado).toBe('COMPLETADA');
      });

      it('el correo viaja sellado y se envía por el emisor: error del proveedor deja pendiente y reintenta sin duplicar', async () => {
        await prepared(90);
        const sent: { to: string; text: string; key: string }[] = [];
        let fail = true;
        const worker = new SecurityMailWorker(
          operator,
          new PostgresSecurityMailRepository(),
          app.get(SecurityMailProtection),
          {
            send: async (message: any) => {
              if (fail) throw new Error('proveedor no disponible');
              sent.push({
                to: message.to,
                text: message.text,
                key: message.idempotencyKey,
              });
            },
          } as never,
        );
        expect(await worker.drain()).toMatchObject({ failed: 1, sent: 0 });
        expect((await challenge(90)).envio).toBe('ERROR');
        expect((await challenge(90)).sellado).not.toBeNull();
        expect((await row(90)).estado).toBe('EN_EJECUCION');
        fail = false;
        expect(await worker.drain()).toMatchObject({ failed: 0, sent: 1 });
        const sentRow = await challenge(90);
        expect([sentRow.envio, sentRow.sellado]).toEqual(['ENVIADO', null]);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.to).toBe(NEW);
        expect(sent[0]!.key).toBe(sentRow.id);
        expect(sent[0]!.text).toMatch(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}/,
        );
        expect(await worker.drain()).toMatchObject({ sent: 0 });
        expect(sent).toHaveLength(1);
      });
    });

    describe('avisos por correo', () => {
      const notices = (n: number) =>
        operator
          .query(
            `SELECT id,tipo,estado_envio AS estado,intentos,reintentar_en AS reintento,aceptado_smtp_en AS aceptado,
                    codigo_error AS codigo,mensaje_envio_cifrado IS NOT NULL AS sellado,referencia_id AS referencia
               FROM control_sql.avisos_privacidad WHERE solicitud_id=$1 ORDER BY creado_en,id`,
            [R(n)],
          )
          .then((r) => r.rows as Record<string, any>[]);
      const mailer = (behaviour: () => 'ok' | 'down' | 'lost') => {
        const calls: {
          to: string;
          subject: string;
          text: string;
          key: string;
        }[] = [];
        return {
          calls,
          mailer: {
            send: async (message: any) => {
              calls.push({
                to: message.to,
                subject: message.subject,
                text: message.text,
                key: message.idempotencyKey,
              });
              const outcome = behaviour();
              if (outcome === 'down')
                throw new Error('proveedor no disponible');
              // The provider accepted the mail but the answer never came back.
              if (outcome === 'lost') throw new Error('respuesta perdida');
            },
          },
        };
      };
      const workerOf = (mail: { send: (m: any) => Promise<void> }) =>
        new PrivacyNoticeWorker(
          operator,
          app.get(SecurityMailProtection),
          mail as never,
        );
      const TEXT = 'Favor de aportar comprobante de domicilio vigente.';

      it('mensaje, ampliación y resolución dejan cada uno un aviso pendiente, visible en el expediente', async () => {
        await seedRequest(91, {
          verified: true,
          estado: 'EN_REVISION',
          tipo: 'ACCESO',
        });
        expect(
          (
            await post(`/requests/${R(91)}/messages`, {
              match: V(1),
              body: { mensaje: TEXT },
            })
          ).status,
        ).toBe(201);
        const extended = await post(`/requests/${R(91)}/extensions`, {
          match: V(2),
          body: { fase: 'RESPUESTA', motivo: 'Complejidad de la solicitud.' },
        });
        expect(extended.status, JSON.stringify(extended.body)).toBe(200);
        await confirmIdentity();
        const resolved = await resolution(91, V(3));
        expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
        const rows = await notices(91);
        expect(
          rows.map((r) => [r.tipo, r.estado, r.intentos, r.aceptado]),
        ).toEqual([
          ['MENSAJE', 'PENDIENTE', 0, null],
          ['AMPLIACION', 'PENDIENTE', 0, null],
          ['RESOLUCION', 'PENDIENTE', 0, null],
        ]);
        const detail = (await get(`/requests/${R(91)}`)).body;
        expect(
          detail.avisos.map((a: any) => [a.tipo, a.estado, a.aceptadoSmtpEn]),
        ).toEqual([
          ['MENSAJE', 'PENDIENTE', null],
          ['AMPLIACION', 'PENDIENTE', null],
          ['RESOLUCION', 'PENDIENTE', null],
        ]);
        expect(JSON.stringify(detail.avisos)).not.toMatch(
          /comprobante|ana\.prueba/,
        );
      });

      it('el proveedor caído deja el aviso en error con reintento diferido; luego se acepta una sola vez', async () => {
        await seedRequest(92);
        await post(`/requests/${R(92)}/messages`, {
          match: V(1),
          body: { mensaje: TEXT },
        });
        let mode: 'ok' | 'down' | 'lost' = 'down';
        const { calls, mailer: mail } = mailer(() => mode);
        const worker = workerOf(mail);
        expect(await worker.drain()).toMatchObject({ failed: 1, sent: 0 });
        const [failed] = await notices(92);
        expect([
          failed!.estado,
          failed!.intentos,
          failed!.codigo,
          failed!.sellado,
        ]).toEqual(['ERROR', 1, 'PROVEEDOR_NO_DISPONIBLE', true]);
        expect(failed!.aceptado).toBeNull();
        expect(failed!.reintento).not.toBeNull();
        // Inside the backoff window nothing is attempted.
        expect(await worker.drain()).toMatchObject({ failed: 0, sent: 0 });
        expect(calls).toHaveLength(1);
        await seed(
          `UPDATE control_sql.avisos_privacidad SET reintentar_en=now()-interval '1 second' WHERE solicitud_id='${R(92)}'`,
        );
        mode = 'ok';
        expect(await worker.drain()).toMatchObject({ failed: 0, sent: 1 });
        const [done] = await notices(92);
        expect([
          done!.estado,
          done!.intentos,
          done!.sellado,
          done!.codigo,
        ]).toEqual(['ENVIADO', 2, false, null]);
        expect(done!.aceptado).not.toBeNull();
        expect(await worker.drain()).toMatchObject({ sent: 0, failed: 0 });
        expect(calls).toHaveLength(2);
        expect(new Set(calls.map((c) => c.key))).toEqual(new Set([done!.id]));
        expect(await notices(92)).toHaveLength(1);
      });

      it('una respuesta perdida no se da por entregada: se reintenta con la misma clave y sin otro aviso', async () => {
        await seedRequest(93);
        await post(`/requests/${R(93)}/messages`, {
          match: V(1),
          body: { mensaje: TEXT },
        });
        let mode: 'ok' | 'down' | 'lost' = 'lost';
        const { calls, mailer: mail } = mailer(() => mode);
        const worker = workerOf(mail);
        expect(await worker.drain()).toMatchObject({ failed: 1 });
        expect((await notices(93))[0]).toMatchObject({
          estado: 'ERROR',
          aceptado: null,
        });
        await seed(
          `UPDATE control_sql.avisos_privacidad SET reintentar_en=NULL WHERE solicitud_id='${R(93)}'`,
        );
        mode = 'ok';
        expect(await worker.drain()).toMatchObject({ sent: 1 });
        expect(calls).toHaveLength(2);
        expect(calls[0]!.key).toBe(calls[1]!.key);
        expect(await notices(93)).toHaveLength(1);
      });

      it('repetir la misma petición no crea otro aviso y el reintento de la intención es idempotente', async () => {
        await seedRequest(94);
        const key = KEY();
        const first = await post(`/requests/${R(94)}/messages`, {
          key,
          match: V(1),
          body: { mensaje: TEXT },
        });
        const replay = await post(`/requests/${R(94)}/messages`, {
          key,
          match: V(1),
          body: { mensaje: TEXT },
        });
        expect([first.status, replay.status]).toEqual([201, 201]);
        expect(await notices(94)).toHaveLength(1);
        // The same act enqueued again, as a retried transaction would, returns the existing task.
        const [existing] = await notices(94);
        await seed(`INSERT INTO control_sql.avisos_privacidad(solicitud_id,tipo,referencia_id,correo_destino)
          VALUES ('${R(94)}','MENSAJE','${existing!.referencia}','otro@example.invalid') ON CONFLICT (tipo,referencia_id) DO NOTHING`);
        expect(await notices(94)).toHaveLength(1);
      });

      it('si la auditoría falla no queda ni la actuación ni su aviso', async () => {
        await seedRequest(95);
        const failed = await failAudit(() =>
          post(`/requests/${R(95)}/messages`, {
            match: V(1),
            body: { mensaje: TEXT },
          }),
        );
        expect(failed.status).toBeGreaterThanOrEqual(500);
        expect(await notices(95)).toHaveLength(0);
        expect(
          await count(
            'SELECT count(*)::int AS n FROM criterika.comunicaciones_privacidad WHERE solicitud_id=$1',
            [R(95)],
          ),
        ).toBe(0);
      });

      it('el correo no lleva el texto privado ni secretos, y ni la auditoría ni la tarea los copian', async () => {
        await seedRequest(96, { verified: true });
        await post(`/requests/${R(96)}/messages`, {
          match: V(1),
          body: { mensaje: TEXT },
        });
        await post(`/requests/${R(96)}/extensions`, {
          match: V(2),
          body: { fase: 'RESPUESTA', motivo: 'Motivo interno confidencial.' },
        });
        const { calls, mailer: mail } = mailer(() => 'ok');
        expect(await workerOf(mail).drain()).toMatchObject({ sent: 2 });
        expect(calls.map((c) => c.to)).toEqual([
          'ana.prueba@example.invalid',
          'ana.prueba@example.invalid',
        ]);
        for (const c of calls) {
          expect(c.subject + c.text).toContain('FOLIO-96');
          expect(c.subject + c.text).not.toMatch(
            /comprobante|confidencial|Bearer|token/i,
          );
        }
        const leaks = await count(
          "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE motivo ILIKE '%comprobante%' OR motivo LIKE '%ana.prueba%'",
        );
        expect(leaks).toBe(0);
        expect(
          await count(
            "SELECT count(*)::int AS n FROM control_sql.avisos_privacidad WHERE solicitud_id=$1 AND (codigo_error ILIKE '%comprobante%' OR correo_destino ILIKE '%comprobante%')",
            [R(96)],
          ),
        ).toBe(0);
      });

      it('agotados los intentos queda AGOTADO y no se reintenta', async () => {
        await seedRequest(97);
        await post(`/requests/${R(97)}/messages`, {
          match: V(1),
          body: { mensaje: TEXT },
        });
        await seed(
          `UPDATE control_sql.avisos_privacidad SET intentos=9 WHERE solicitud_id='${R(97)}'`,
        );
        const { calls, mailer: mail } = mailer(() => 'down');
        const worker = workerOf(mail);
        expect(await worker.drain()).toMatchObject({ failed: 1 });
        expect((await notices(97))[0]).toMatchObject({
          estado: 'ERROR',
          intentos: 10,
          codigo: 'AGOTADO',
          reintento: null,
        });
        expect(await worker.drain()).toMatchObject({ failed: 0, sent: 0 });
        expect(calls).toHaveLength(1);
      });

      /** A worker whose lock waits until the gate opens: its candidate list is already read. */
      const gated = (gate: Promise<void>) => {
        const pool = {
          connect: async () => {
            const client: any = await operator.connect();
            const query = client.query.bind(client);
            client.query = async (sql: unknown, ...rest: unknown[]) => {
              if (String(sql).includes('pg_try_advisory_lock')) await gate;
              return query(sql, ...rest);
            };
            return client;
          },
        };
        return (mail: { send: (m: any) => Promise<void> }) =>
          new PrivacyNoticeWorker(
            pool as never,
            app.get(SecurityMailProtection),
            mail as never,
          );
      };

      it('un segundo worker con el candidato ya leído no envía si el primero programó un reintento', async () => {
        await seedRequest(98);
        await post(`/requests/${R(98)}/messages`, {
          match: V(1),
          body: { mensaje: TEXT },
        });
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        const second = mailer(() => 'ok');
        const stale = gated(gate)(second.mailer);
        const waiting = stale.drain();
        // Let the stale worker read its candidates and stop at the lock.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const first = mailer(() => 'down');
        expect(await workerOf(first.mailer).drain()).toMatchObject({
          failed: 1,
        });
        open();
        expect(await waiting).toMatchObject({ sent: 0, failed: 0 });
        expect(second.calls).toHaveLength(0);
        const [after] = await notices(98);
        expect([after!.estado, after!.intentos]).toEqual(['ERROR', 1]);
        expect(after!.reintento).not.toBeNull();
      });

      it('desde nueve intentos, tras el décimo fallo no hay undécima llamada ni error de restricción', async () => {
        await seedRequest(99);
        await post(`/requests/${R(99)}/messages`, {
          match: V(1),
          body: { mensaje: TEXT },
        });
        await seed(
          `UPDATE control_sql.avisos_privacidad SET intentos=9 WHERE solicitud_id='${R(99)}'`,
        );
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        const second = mailer(() => 'down');
        const waiting = gated(gate)(second.mailer).drain();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const first = mailer(() => 'down');
        expect(await workerOf(first.mailer).drain()).toMatchObject({
          failed: 1,
        });
        open();
        expect(await waiting).toMatchObject({ sent: 0, failed: 0 });
        expect(second.calls).toHaveLength(0);
        expect((await notices(99))[0]).toMatchObject({
          estado: 'ERROR',
          intentos: 10,
          codigo: 'AGOTADO',
        });
        expect(await notices(99)).toHaveLength(1);
      });

      it('el API no puede alterar ni borrar avisos ajenos a su rol: solo mantenimiento los elimina', async () => {
        const privileges = await one(
          `SELECT has_table_privilege('criterika_app','control_sql.avisos_privacidad','DELETE') AS borrar,
                  has_table_privilege('criterika_app','control_sql.avisos_privacidad','INSERT') AS insertar,
                  has_table_privilege('criterika_maintenance','control_sql.avisos_privacidad','DELETE') AS mantenimiento`,
        );
        expect(privileges).toEqual({
          borrar: false,
          insertar: true,
          mantenimiento: true,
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
