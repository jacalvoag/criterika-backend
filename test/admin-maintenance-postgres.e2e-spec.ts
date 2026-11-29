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
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const integrationEnabled = process.env['ADMIN_MAINTENANCE_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const PATH = '/api/v1/admin/maintenance/status';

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
  'estado de mantenimiento con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let playerToken: string;
    const get = (token = adminToken) =>
      request(app.getHttpServer())
        .get(PATH)
        .set('Authorization', `Bearer ${token}`);
    const states = async () =>
      (
        await operator.query(
          'SELECT * FROM criterika.estados_tareas ORDER BY nombre',
        )
      ).rows;
    const auditCount = async () =>
      (
        await operator.query(
          'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
        )
      ).rows[0].n as number;
    const newAdminSession = () =>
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
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ),
      );
      await seedTaskStates(operator);
      await operator.query(
        `UPDATE criterika.estados_tareas SET estado='ERROR',pendientes=2,
           ultima_ejecucion_en='2026-11-28T10:00:00Z',codigo_error='consulta SQL interna'
         WHERE nombre='DEPURACION'`,
      );
      await operator.query(
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
         VALUES ($1,'JUGADOR','jugador@example.invalid','jugador@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      adminToken = (await newAdminSession()).accessToken;
      const runner = app.get(TransactionRunner);
      playerToken = (
        await runner.run(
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

    it('200 con cinco tareas sanitizadas, encabezados y sin escrituras', async () => {
      const before = await states();
      const audits = await auditCount();
      const r = await get().expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.headers['etag']).toBeUndefined();
      expect(r.body.tareas.map((t: { nombre: string }) => t.nombre)).toEqual([
        'INTENTOS',
        'DEPURACION',
        'INCONSISTENCIAS',
        'INACTIVIDAD',
        'ELIMINACIONES',
      ]);
      expect(r.body.tareas[1]).toEqual({
        nombre: 'DEPURACION',
        ultimaEjecucionEn: '2026-11-28T10:00:00.000Z',
        ultimoExitoEn: null,
        estado: 'ERROR',
        pendientes: 2,
        codigoError: 'TASK_FAILED',
      });
      expect(r.body.tareas[0]).toMatchObject({
        estado: 'PENDIENTE',
        ultimaEjecucionEn: null,
        codigoError: null,
      });
      expect(JSON.stringify(r.body)).not.toContain('consulta SQL');
      expect(await states()).toEqual(before);
      expect(await auditCount()).toBe(audits);
      const conditional = await get().set('If-None-Match', '*');
      expect(conditional.status).toBe(200);
    });

    it('parámetros: 400', async () => {
      const r = await request(app.getHttpServer())
        .get(`${PATH}?x=1`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(400);
      expect(r.body.code).toBe('INVALID_REQUEST');
    });

    it('sin token, token de jugador, basura o cookie: 401 con Bearer', async () => {
      for (const r of [
        await request(app.getHttpServer()).get(PATH),
        await get(playerToken),
        await get('basura'),
        await request(app.getHttpServer())
          .get(PATH)
          .set('Cookie', 'sesion=abc'),
      ]) {
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
      }
    });

    it('sesión revocada y cuenta inhabilitada: 401', async () => {
      const extra = await newAdminSession();
      await get(extra.accessToken).expect(200);
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [extra.sessionId],
      );
      await get(extra.accessToken).expect(401);
      await operator.query(
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        [ADMIN],
      );
      try {
        const r = await get().expect(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
      } finally {
        await operator.query(
          "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
          [ADMIN],
        );
      }
    });
  },
);
