import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_OVERVIEW_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const PLAYER_2 = '00000000-0000-4000-8000-0000000000c2';
const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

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
  'identidad y panel administrativos con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let playerToken: string;
    const get = (path: 'me' | 'dashboard', token = adminToken) =>
      request(app.getHttpServer())
        .get(`/api/v1/admin/${path}`)
        .set('Authorization', `Bearer ${token}`);
    const auditCount = async () =>
      (
        await operator.query(
          'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
        )
      ).rows[0].n as number;
    const issueAdmin = () =>
      app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
    /** Waits for a real lock wait observed in the server, not for a fixed pause. */
    const waitUntilBlocked = async () => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const { rows } = await operator.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_stat_activity
           WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`,
        );
        if (Number(rows[0].n) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('La lectura nunca quedó esperando un bloqueo.');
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
      operator = new Pool({ connectionString: localOperatorUrl(), max: 3 });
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
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ),
      );
      for (const [player, email] of [
        [PLAYER, 'jugador1@example.invalid'],
        [PLAYER_2, 'jugador2@example.invalid'],
      ]) {
        await operator.query(
          `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
           VALUES ($1,'JUGADOR',$2,$2,'$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
          [player, email],
        );
        await operator.query(
          'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
          [player],
        );
      }
      // Fictitious learning content, sanctions, cases and requests.
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios del panel.')",
        );
        await client.query('SET LOCAL session_replication_role=replica');
        await client.query(`
          INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES
            ('${id(0x100)}','U1','F',1,'PUBLICADO'),('${id(0x110)}','U2','F',2,'PUBLICADO'),
            ('${id(0x120)}','U3','F',3,'BORRADOR'),('${id(0x130)}','U4','F',4,'DESHABILITADO');
          INSERT INTO criterika.niveles(id,unidad_id,orden,tipo,nombre_borrador,estado,revision_publicada_id) VALUES
            ('${id(0x101)}','${id(0x100)}',1,'NORMAL','N','PUBLICADO','${id(0x201)}'),
            ('${id(0x102)}','${id(0x100)}',2,'NORMAL','N','PUBLICADO','${id(0x202)}'),
            ('${id(0x103)}','${id(0x100)}',3,'NORMAL','N','PUBLICADO','${id(0x203)}'),
            ('${id(0x104)}','${id(0x100)}',4,'NORMAL','N','BORRADOR',NULL),
            ('${id(0x105)}','${id(0x110)}',1,'NORMAL','N','DESHABILITADO','${id(0x205)}');
          INSERT INTO criterika.revisiones_nivel(id,nivel_id,numero,nombre_publicado) VALUES
            ('${id(0x201)}','${id(0x101)}',1,'P'),('${id(0x202)}','${id(0x102)}',1,'P'),
            ('${id(0x203)}','${id(0x103)}',1,'P'),('${id(0x205)}','${id(0x105)}',1,'P');
          INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en,levantada_en,version) VALUES
            ('${id(0x301)}','${PLAYER}','TEMPORAL','Vence pronto, primera',  '${ADMIN}',now()-interval '1 day',now()+interval '5 hours',NULL,2),
            ('${id(0x302)}','${PLAYER_2}','TEMPORAL','Vence pronto, segunda','${ADMIN}',now()-interval '1 day',now()+interval '2 hours',NULL,1),
            ('${id(0x303)}','${PLAYER}','TEMPORAL','Vence en tres días....','${ADMIN}',now()-interval '1 day',now()+interval '3 days',NULL,1),
            ('${id(0x304)}','${PLAYER}','TEMPORAL','Ya vencida, no vigente','${ADMIN}',now()-interval '3 days',now()-interval '1 day',NULL,1),
            ('${id(0x305)}','${PLAYER}','TEMPORAL','Levantada antes......','${ADMIN}',now()-interval '1 day',now()+interval '3 hours',now()-interval '1 hour',1),
            ('${id(0x306)}','${PLAYER_2}','TEMPORAL','Empieza en el futuro.','${ADMIN}',now()+interval '1 hour',now()+interval '2 hours',NULL,1),
            ('${id(0x307)}','${PLAYER_2}','BLOQUEO','Bloqueo vigente.....','${ADMIN}',now()-interval '1 day',NULL,NULL,1),
            ('${id(0x308)}','${PLAYER}','BLOQUEO','Bloqueo levantado....','${ADMIN}',now()-interval '1 day',NULL,now()-interval '1 hour',1);
          INSERT INTO criterika.casos_revision(id,jugador_id,tipo,estado,descripcion,resultado,motivo_resolucion,resuelto_en) VALUES
            ('${id(0x401)}','${PLAYER}','OTRO','PENDIENTE','Caso uno',NULL,NULL,NULL),
            ('${id(0x402)}','${PLAYER}','OTRO','PENDIENTE','Caso dos',NULL,NULL,NULL),
            ('${id(0x403)}','${PLAYER}','OTRO','RESUELTO','Caso tres','DESCARTADO','Sin hallazgos',now());
          INSERT INTO criterika.solicitudes_privacidad(id,folio,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,estado,limite_respuesta_en) VALUES
            ('${id(0x501)}','F-1','Ana','a@example.invalid','ACCESO','TODOS_MIS_DATOS','d','RECIBIDA',now()+interval '20 days'),
            ('${id(0x502)}','F-2','Ana','a@example.invalid','ACCESO','TODOS_MIS_DATOS','d','EN_EJECUCION',now()+interval '20 days'),
            ('${id(0x503)}','F-3','Ana','a@example.invalid','ACCESO','TODOS_MIS_DATOS','d','COMPLETADA',now()+interval '20 days');
        `);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      adminToken = (await issueAdmin()).accessToken;
      const player = await app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
          (tx) =>
            app
              .get(RegistrationPlayerSessionsService)
              .issueForNewPlayer(tx, PLAYER, new Date()),
        );
      playerToken = player.accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    it('/admin/me devuelve solo la identidad de la sesión, sin caché y sin auditoría', async () => {
      const before = await auditCount();
      const name = (
        await operator.query(
          'SELECT nombre FROM criterika.cuentas WHERE id=$1',
          [ADMIN],
        )
      ).rows[0].nombre as string;
      const r = await get('me').expect(200);
      expect(r.body).toEqual({ id: ADMIN, nombre: name, rol: 'ADMINISTRADOR' });
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.headers['etag']).toBeUndefined();
      expect((await get('me').set('If-None-Match', '*')).status).toBe(200);
      expect(await auditCount()).toBe(before);
    });

    it('/admin/dashboard cuenta con datos reales, lista solo las suspensiones por vencer y no expone datos personales', async () => {
      const before = await auditCount();
      const started = Date.now();
      const r = await get('dashboard').expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['etag']).toBeUndefined();
      expect(Object.keys(r.body).sort()).toEqual([
        'casosPendientes',
        'generadoEn',
        'jugadores',
        'nivelesPublicados',
        'sancionesVigentes',
        'solicitudesPrivacidadPendientes',
        'suspensionesPorVencer',
        'unidadesPublicadas',
      ]);
      expect(r.body).toMatchObject({
        jugadores: 2,
        unidadesPublicadas: 2,
        nivelesPublicados: 3,
        // 301, 302, 303 (temporales) y 307 (bloqueo).
        sancionesVigentes: 4,
        casosPendientes: 2,
        solicitudesPrivacidadPendientes: 2,
      });
      expect(
        r.body.suspensionesPorVencer.map((s: { id: string }) => s.id),
      ).toEqual([id(0x302), id(0x301)]);
      expect(r.body.suspensionesPorVencer[1]).toEqual({
        id: id(0x301),
        jugadorId: PLAYER,
        tipo: 'TEMPORAL',
        motivo: 'Vence pronto, primera',
        administradorId: ADMIN,
        inicio: expect.stringMatching(/Z$/),
        venceEn: expect.stringMatching(/Z$/),
        levantadaEn: null,
        vigente: true,
        version: 2,
      });
      const generated = Date.parse(r.body.generadoEn);
      expect(generated).toBeGreaterThanOrEqual(started - 1000);
      expect(generated).toBeLessThanOrEqual(Date.now() + 1000);
      expect(JSON.stringify(r.body)).not.toMatch(/@example|Prueba|argon2/);
      expect(await auditCount()).toBe(before);
    });

    it.each([
      ['RECIBIDA', 1],
      ['VERIFICANDO_IDENTIDAD', 1],
      ['EN_REVISION', 1],
      ['RESUELTA', 1],
      ['EN_EJECUCION', 1],
      ['COMPLETADA', 0],
    ])(
      'solicitudesPrivacidadPendientes: una solicitud %s suma %i',
      async (estado, delta) => {
        const pending = async () =>
          (await get('dashboard').expect(200)).body
            .solicitudesPrivacidadPendientes as number;
        const before = await pending();
        const extra = id(0x5f0);
        await operator.query(
          `INSERT INTO criterika.solicitudes_privacidad(id,folio,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,estado,limite_respuesta_en)
           VALUES ($1,'F-ESTADO','Ana','a@example.invalid','ACCESO','TODOS_MIS_DATOS','d',$2,now()+interval '20 days')`,
          [extra, estado],
        );
        try {
          expect(await pending()).toBe(before + delta);
        } finally {
          await operator.query(
            'DELETE FROM criterika.solicitudes_privacidad WHERE id=$1',
            [extra],
          );
        }
      },
    );

    it('sin token, con token de jugador o basura: 401 con Bearer', async () => {
      for (const path of ['me', 'dashboard'] as const)
        for (const r of [
          await request(app.getHttpServer()).get(`/api/v1/admin/${path}`),
          await get(path, playerToken),
          await get(path, 'basura'),
        ]) {
          expect(r.status).toBe(401);
          expect(r.headers['www-authenticate']).toBe('Bearer');
          expect(r.headers['cache-control']).toBe('no-store');
        }
    });

    it.each(['me', 'dashboard'] as const)(
      '%s: una sesión revocada mientras la lectura espera el bloqueo de la cuenta responde 401',
      async (path) => {
        const extra = await issueAdmin();
        await get(path, extra.accessToken).expect(200);
        const blocker = await operator.connect();
        try {
          await blocker.query('BEGIN');
          await blocker.query(
            'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
            [ADMIN],
          );
          const pending = get(path, extra.accessToken).then((r) => r);
          await waitUntilBlocked();
          await blocker.query(
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [extra.sessionId],
          );
          await blocker.query('COMMIT');
          const r = await pending;
          expect(r.status).toBe(401);
          expect(r.headers['www-authenticate']).toBe('Bearer');
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          blocker.release();
        }
      },
    );

    it('la cuenta deshabilitada durante la espera también responde 401 y se recupera al habilitarla', async () => {
      const blocker = await operator.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
          [ADMIN],
        );
        const pending = get('dashboard').then((r) => r);
        await waitUntilBlocked();
        await blocker.query(
          "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
          [ADMIN],
        );
        await blocker.query('COMMIT');
        expect((await pending).status).toBe(401);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
        await operator.query(
          "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
          [ADMIN],
        );
      }
      await get('me').expect(200);
    });
  },
);
