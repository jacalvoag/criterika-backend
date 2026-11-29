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

const integrationEnabled = process.env['ADMIN_AUDIT_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const evId = (n: number) =>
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
  'consulta administrativa de auditoría con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const get = (path: string, token = adminToken) =>
      request(app.getHttpServer())
        .get(`/api/v1/admin/audit-events${path}`)
        .set('Authorization', `Bearer ${token}`);
    const auditCount = async () =>
      (
        await operator.query(
          'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
        )
      ).rows[0].n as number;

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
      if (tables.length !== 53)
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
      await operator.query(
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
         VALUES ($1,'JUGADOR','jugador@example.invalid','jugador@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      await operator.query(
        `INSERT INTO criterika.eventos_auditoria
          (id,actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,ocurrido_en,request_id,resultado,expira_en)
         VALUES ($1,'SISTEMA',NULL,'PRUEBA_HTTP','PRUEBA',NULL,date_trunc('second',now())+interval '1 microsecond',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day'),
                ($2,'SISTEMA',NULL,'PRUEBA_HTTP','PRUEBA',NULL,date_trunc('second',now())+interval '2 microsecond',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day'),
                ($3,'SISTEMA',NULL,'PRUEBA_HTTP','PRUEBA',NULL,now()-interval '2 days',gen_random_uuid(),'CONFIRMADO',now()-interval '1 day')`,
        [evId(1), evId(2), evId(3)],
      );
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      const runner = app.get(TransactionRunner);
      const issued = await runner.run(
        { tipo: 'SISTEMA', requestId: randomUUID() },
        (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
      );
      adminToken = issued.accessToken;
      adminSession = issued.sessionId;
      const player = await runner.run(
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

    it('lista paginada con cursor, sin caché y sin generar auditoría', async () => {
      const before = await auditCount();
      const first = await get('?accion=PRUEBA_HTTP&limit=1').expect(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.headers['etag']).toBeUndefined();
      expect(first.body.items.map((i: { id: string }) => i.id)).toEqual([
        evId(2),
      ]);
      expect(typeof first.body.nextCursor).toBe('string');
      const second = await get(
        `?accion=PRUEBA_HTTP&limit=1&cursor=${first.body.nextCursor}`,
      ).expect(200);
      expect(second.body.items.map((i: { id: string }) => i.id)).toEqual([
        evId(1),
      ]);
      expect(second.body.nextCursor).toBeNull();
      const conditional = await get('?accion=PRUEBA_HTTP').set(
        'If-None-Match',
        '*',
      );
      expect(conditional.status).toBe(200);
      expect(await auditCount()).toBe(before);
    });

    it('cursor ajeno, alterado o con otros filtros: INVALID_CURSOR', async () => {
      const first = await get('?accion=PRUEBA_HTTP&limit=1').expect(200);
      const cursor: string = first.body.nextCursor;
      for (const q of [
        `?accion=OTRA&limit=1&cursor=${cursor}`,
        `?accion=PRUEBA_HTTP&limit=1&cursor=${cursor}x`,
        `?accion=PRUEBA_HTTP&limit=1&cursor=abc`,
      ]) {
        const r = await get(q).expect(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
        expect(r.headers['content-type']).toMatch(/problem\+json/);
        expect(JSON.stringify(r.body)).not.toContain(cursor);
      }
    });

    it('validación semántica 422 y parámetros mal formados 400', async () => {
      for (const q of ['?limit=0', '?desde=ayer', '?administradorId=x'])
        expect((await get(q).expect(422)).body.code).toBe('VALIDATION_FAILED');
      expect(
        (
          await get(
            '?desde=2026-12-01T00:00:00Z&hasta=2026-11-01T00:00:00Z',
          ).expect(422)
        ).body.code,
      ).toBe('VALIDATION_FAILED');
      expect((await get('?otro=1').expect(400)).body.code).toBe(
        'INVALID_REQUEST',
      );
    });

    it('detalle, inexistente y vencido devuelven el mismo 404', async () => {
      const ok = await get(`/${evId(1)}`).expect(200);
      expect(ok.body).toMatchObject({
        id: evId(1),
        actorTipo: 'SISTEMA',
        administradorId: null,
        cambios: [],
      });
      const missing = await get(`/${randomUUID()}`).expect(404);
      const expired = await get(`/${evId(3)}`).expect(404);
      expect(missing.body.code).toBe('RESOURCE_NOT_FOUND');
      expect(expired.body.code).toBe('RESOURCE_NOT_FOUND');
      await get('/no-uuid').expect(400);
    });

    it('sin token o con token de jugador: 401 con Bearer', async () => {
      for (const r of [
        await request(app.getHttpServer()).get('/api/v1/admin/audit-events'),
        await get('', playerToken),
        await get('', 'basura'),
        await request(app.getHttpServer())
          .get('/api/v1/admin/audit-events')
          .set('Cookie', 'sesion=abc'),
      ]) {
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
      }
    });

    it('sesión revocada: 401 y la cuenta deshabilitada también', async () => {
      const extra = await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
      await get('', extra.accessToken).expect(200);
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [extra.sessionId],
      );
      await get('', extra.accessToken).expect(401);
      await operator.query(
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        [ADMIN],
      );
      const r = await get('').expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      await operator.query(
        "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
        [ADMIN],
      );
      expect(adminSession).toBeTruthy();
    });
  },
);
