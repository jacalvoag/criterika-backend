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

const integrationEnabled = process.env['PRIVACY_HTTP_TEST'] === '1';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000012';
const LEAVING = '00000000-0000-4000-8000-000000000010';
const NOTICE = '00000000-0000-4000-8000-000000000102';
const body = {
  tipo: 'RECTIFICACION',
  alcance: 'DATOS_ESPECIFICOS',
  descripcion: 'Solicito corregir el nombre registrado en mi cuenta.',
  rectificaciones: [{ campo: 'NOMBRE', valor: 'Nombre corregido' }],
};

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

function expectProblem(
  r: request.Response,
  status: number,
  code: string,
): void {
  expect(r.status).toBe(status);
  expect(r.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.headers['x-request-id']).toBe(r.body.requestId);
  expect(r.body.code).toBe(code);
}

describe.skipIf(!integrationEnabled)(
  'privacidad propia HTTP con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let token: string;
    let otherToken: string;
    const server = () => app.getHttpServer();
    const create = (payload: unknown = body, key = randomUUID(), t = token) =>
      request(server())
        .post('/api/v1/me/privacy/requests')
        .set('Authorization', `Bearer ${t}`)
        .set('Idempotency-Key', key)
        .send(payload as object);
    const count = async () =>
      (
        await operator.query(
          'SELECT count(*)::int AS n FROM criterika.solicitudes_privacidad',
        )
      ).rows[0].n as number;
    const issue = (account: string) =>
      app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: account, requestId: randomUUID() },
          (tx) =>
            app
              .get(RegistrationPlayerSessionsService)
              .issueForNewPlayer(tx, account, new Date()),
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
      vi.stubEnv(
        'PRIVACY_IDENTITY_INSTRUCTIONS',
        'Instrucciones ficticias para acreditar identidad.',
      );
      vi.stubEnv(
        'PRIVACY_RETENTION_POLICY_URL',
        'https://example.invalid/privacidad/retencion',
      );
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
      await seedTaskStates(operator);
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/01_flujo_jugable.sql', import.meta.url),
          'utf8',
        ),
      );
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ).replace(
          /INSERT INTO criterika.cuentas[\s\S]*?FROM generate_series\(1,3\) n;/,
          '',
        ),
      );
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      token = (await issue(PLAYER)).accessToken;
      otherToken = (await issue(OTHER)).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    it('ayuda pública con responsable, canal y aviso vigente reales de la configuración', async () => {
      const r = await request(server()).get('/api/v1/privacy/help').expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.headers['etag']).toBeUndefined();
      expect(r.body).toEqual({
        responsable: 'Responsable ficticio',
        medioContacto: 'ficticio@example.invalid',
        instruccionesIdentidad:
          'Instrucciones ficticias para acreditar identidad.',
        politicaRetencionUrl: 'https://example.invalid/privacidad/retencion',
        avisoVersionId: NOTICE,
      });
      expectProblem(
        await request(server()).get('/api/v1/privacy/help?x=1'),
        400,
        'INVALID_REQUEST',
      );
    });

    it('sin credenciales: 401 Bearer en todas las rutas propias, sin efectos', async () => {
      const id = randomUUID();
      for (const r of [
        await request(server()).get('/api/v1/me/privacy/requests'),
        await request(server()).get(`/api/v1/me/privacy/requests/${id}`),
        await request(server())
          .post('/api/v1/me/privacy/requests')
          .set('Idempotency-Key', randomUUID())
          .send(body),
        await request(server())
          .post(`/api/v1/me/privacy/requests/${id}/messages`)
          .set('Idempotency-Key', randomUUID())
          .send({ mensaje: 'Hola' }),
      ]) {
        expectProblem(r, 401, 'AUTHENTICATION_REQUIRED');
        expect(r.headers['www-authenticate']).toBe('Bearer');
      }
      expect(await count()).toBe(0);
    });

    it('alta 202 con replay, lista, detalle y mensaje 201 del propietario', async () => {
      const key = randomUUID();
      const created = await create(body, key).expect(202);
      expect(created.headers['idempotency-replayed']).toBe('false');
      expect(created.headers['cache-control']).toBe('no-store');
      expect(created.body).toMatchObject({
        id: expect.any(String),
        estado: 'RECIBIDA',
        mensaje: expect.any(String),
      });
      const replay = await create(body, key).expect(202);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(created.body);
      expect(await count()).toBe(1);

      const list = await request(server())
        .get('/api/v1/me/privacy/requests?limit=10')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(list.body.nextCursor).toBeNull();
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).toMatchObject({
        id: created.body.id,
        tipo: 'RECTIFICACION',
        rectificacionesSolicitadas: body.rectificaciones,
      });

      const message = await request(server())
        .post(`/api/v1/me/privacy/requests/${created.body.id}/messages`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', randomUUID())
        .send({ mensaje: 'Adjunto la aclaración pedida.' })
        .expect(201);
      expect(message.headers['idempotency-replayed']).toBe('false');
      const detail = await request(server())
        .get(`/api/v1/me/privacy/requests/${created.body.id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(detail.headers['cache-control']).toBe('no-store');
      expect(detail.body.mensajes).toEqual([message.body]);
    });

    it('expediente ajeno: 404 en detalle y mensaje', async () => {
      const created = await create().expect(202);
      expectProblem(
        await request(server())
          .get(`/api/v1/me/privacy/requests/${created.body.id}`)
          .set('Authorization', `Bearer ${otherToken}`),
        404,
        'RESOURCE_NOT_FOUND',
      );
      expectProblem(
        await request(server())
          .post(`/api/v1/me/privacy/requests/${created.body.id}/messages`)
          .set('Authorization', `Bearer ${otherToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({ mensaje: 'Intento ajeno' }),
        404,
        'RESOURCE_NOT_FOUND',
      );
    });

    it('validaciones: clave ausente, JSON roto, 422 con errores, ID mal formado', async () => {
      const before = await count();
      expectProblem(
        await request(server())
          .post('/api/v1/me/privacy/requests')
          .set('Authorization', `Bearer ${token}`)
          .send(body),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      const broken = await request(server())
        .post('/api/v1/me/privacy/requests')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', randomUUID())
        .set('Content-Type', 'application/json')
        .send('{"tipo":');
      expect(broken.status).toBe(400);
      const invalid = await create({ ...body, rectificaciones: [] });
      expectProblem(invalid, 422, 'VALIDATION_FAILED');
      expect(invalid.body.errors).toEqual([
        expect.objectContaining({ path: 'rectificaciones', code: 'REQUIRED' }),
      ]);
      expectProblem(
        await create({ ...body, tipo: 'CANCELACION', usuarioId: OTHER }),
        422,
        'VALIDATION_FAILED',
      );
      expectProblem(
        await request(server())
          .get('/api/v1/me/privacy/requests/no-es-uuid')
          .set('Authorization', `Bearer ${token}`),
        400,
        'INVALID_REQUEST',
      );
      expectProblem(
        await request(server())
          .get('/api/v1/me/privacy/requests?cursor=%%%')
          .set('Authorization', `Bearer ${token}`),
        400,
        'INVALID_CURSOR',
      );
      expect(await count()).toBe(before);
    });

    it('misma clave con otro cuerpo: 409; cancelación total repetida: 409 sin duplicar', async () => {
      const key = randomUUID();
      await create(body, key).expect(202);
      expectProblem(
        await create(
          { ...body, descripcion: 'Otra descripción distinta.' },
          key,
        ),
        409,
        'IDEMPOTENCY_KEY_REUSED',
      );
      const cancel = {
        tipo: 'CANCELACION',
        alcance: 'TODOS_MIS_DATOS',
        descripcion: 'Solicito cancelar todos mis datos.',
      };
      await create(cancel, randomUUID(), otherToken).expect(202);
      const before = await count();
      expectProblem(
        await create(cancel, randomUUID(), otherToken),
        409,
        'PRIVACY_REQUEST_PENDING',
      );
      expect(await count()).toBe(before);
    });

    it('exportación propia: 401 sin sesión, 403 sin identidad reciente y 200 con descarga privada del propietario', async () => {
      const route = '/api/v1/me/privacy/export';
      const anonymous = await request(server()).get(route);
      expectProblem(anonymous, 401, 'AUTHENTICATION_REQUIRED');
      await operator.query(
        'UPDATE criterika.sesiones SET identidad_confirmada_en=NULL WHERE cuenta_id=$1',
        [PLAYER],
      );
      const stale = await request(server())
        .get(route)
        .set('Authorization', `Bearer ${token}`);
      expectProblem(stale, 403, 'REAUTHENTICATION_REQUIRED');
      expect(stale.text).not.toContain('Nombre corregido');
      await operator.query(
        'UPDATE criterika.sesiones SET identidad_confirmada_en=now() WHERE cuenta_id=$1',
        [PLAYER],
      );
      const ok = await request(server())
        .get(route)
        .set('Authorization', `Bearer ${token}`);
      expect(ok.status).toBe(200);
      expect(ok.headers['content-type']).toMatch(/^application\/json/);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.headers['content-disposition']).toMatch(
        /^attachment; filename="criterika-datos-\d{4}-\d{2}-\d{2}\.json"$/,
      );
      expect(ok.headers['x-request-id']).toBeTruthy();
      expect(JSON.stringify(ok.body)).toContain(PLAYER);
      expect(JSON.stringify(ok.body)).not.toContain(OTHER);
      const other = await request(server())
        .get(route)
        .set('Authorization', `Bearer ${otherToken}`);
      expectProblem(other, 403, 'REAUTHENTICATION_REQUIRED');
    });

    it('eliminación de cuenta: exige identidad reciente, restringe, revoca sesiones y no borra nada', async () => {
      const route = '/api/v1/me/deletion-requests';
      const leaving = (await issue(LEAVING)).accessToken;
      const post = (payload: unknown, key = randomUUID(), t = leaving) =>
        request(server())
          .post(route)
          .set('Authorization', `Bearer ${t}`)
          .set('Idempotency-Key', key)
          .send(payload as object);
      expectProblem(
        await request(server())
          .post(route)
          .send({ confirmarEliminacion: true }),
        401,
        'AUTHENTICATION_REQUIRED',
      );
      await operator.query(
        'UPDATE criterika.sesiones SET identidad_confirmada_en=NULL WHERE cuenta_id=$1',
        [LEAVING],
      );
      const before = await count();
      expectProblem(
        await post({ confirmarEliminacion: true }),
        403,
        'REAUTHENTICATION_REQUIRED',
      );
      expect(await count()).toBe(before);
      await operator.query(
        'UPDATE criterika.sesiones SET identidad_confirmada_en=now() WHERE cuenta_id=$1',
        [LEAVING],
      );
      for (const bad of [
        {},
        { confirmarEliminacion: false },
        { confirmarEliminacion: true, otro: 1 },
      ])
        expectProblem(await post(bad), 422, 'VALIDATION_FAILED');
      expect(await count()).toBe(before);
      const key = randomUUID();
      const ok = await post({ confirmarEliminacion: true }, key);
      expect(ok.status).toBe(202);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.headers['idempotency-replayed']).toBe('false');
      expect(ok.body).toMatchObject({
        cuentaRestringida: true,
        sesionesRevocadas: true,
        solicitud: { estado: expect.any(String) },
      });
      expect(ok.body.mensaje).toMatch(/no es inmediata/);
      expect(await count()).toBe(before + 1);
      const { rows } = await operator.query(
        `SELECT c.situacion_operativa,
                (SELECT count(*)::int FROM criterika.sesiones s WHERE s.cuenta_id=c.id AND s.revocada_en IS NULL) AS vivas,
                (SELECT count(*)::int FROM criterika.solicitudes_privacidad p WHERE p.titular_cuenta_id=c.id AND p.tipo='CANCELACION' AND p.alcance='TODOS_MIS_DATOS' AND p.estado<>'COMPLETADA') AS abiertas,
                (SELECT count(*)::int FROM control_sql.trabajos_eliminacion t WHERE t.cuenta_id=c.id) AS trabajos
           FROM criterika.cuentas c WHERE c.id=$1`,
        [LEAVING],
      );
      expect(rows[0]).toEqual({
        situacion_operativa: 'CANCELACION_EN_PROCESO',
        vivas: 0,
        abiertas: 1,
        trabajos: 0,
      });
      expectProblem(
        await post({ confirmarEliminacion: true }, key),
        401,
        'AUTHENTICATION_REQUIRED',
      );
      expect(await count()).toBe(before + 1);
    });

    it('eliminación de cuenta: con una cancelación total ya abierta responde 409 y no cambia la cuenta', async () => {
      await operator.query(
        'UPDATE criterika.sesiones SET identidad_confirmada_en=now() WHERE cuenta_id=$1',
        [OTHER],
      );
      const before = await count();
      expectProblem(
        await request(server())
          .post('/api/v1/me/deletion-requests')
          .set('Authorization', `Bearer ${otherToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({ confirmarEliminacion: true }),
        409,
        'PRIVACY_REQUEST_PENDING',
      );
      expect(await count()).toBe(before);
      const { rows } = await operator.query(
        `SELECT situacion_operativa,(SELECT count(*)::int FROM criterika.sesiones s WHERE s.cuenta_id=c.id AND s.revocada_en IS NULL) AS vivas FROM criterika.cuentas c WHERE id=$1`,
        [OTHER],
      );
      expect(rows[0].situacion_operativa).toBe('HABILITADA');
      expect(rows[0].vivas).toBeGreaterThan(0);
    });
  },
);
