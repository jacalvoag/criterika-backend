import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { SecurityMailProtection } from '../src/infrastructure/registration/security-mail-protection.js';
import {
  MEDIA_OBJECTS,
  type MediaObjects,
} from '../src/modules/media/media-objects.port.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const integrationEnabled = process.env['PRIVACY_INTAKE_HTTP_TEST'] === '1';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000012';
const EMAIL = 'canal-externo@example.invalid';
const requestBody = {
  nombreSolicitante: 'Persona Solicitante',
  tipo: 'ACCESO',
  alcance: 'TODOS_MIS_DATOS',
  descripcion: 'Solicito una copia de mis datos personales.',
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

function expectProblem(r: request.Response, status: number, code: string) {
  expect(r.status).toBe(status);
  expect(r.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.headers['x-request-id']).toBe(r.body.requestId);
  expect(r.body.code).toBe(code);
}

function pdf(): Buffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
  ];
  let text = '%PDF-1.7\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(text.length);
    text += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = text.length;
  text +=
    'xref\n0 4\n0000000000 65535 f \n' +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

describe.skipIf(!integrationEnabled)(
  'canal externo de privacidad HTTP con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let playerToken: string;
    let otherToken: string;
    const stored = new Map<string, Buffer>();
    const objects: MediaObjects = {
      prefix: 'privacy/',
      async put(key, body) {
        stored.set(key, body);
      },
      async read(key) {
        const body = stored.get(key);
        if (!body) throw new Error('ausente');
        return body;
      },
    };
    const server = () => app.getHttpServer();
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
    const start = (correo = EMAIL, key = randomUUID()) =>
      request(server())
        .post('/api/v1/privacy/intake-challenges')
        .set('Idempotency-Key', key)
        .send({ correo });
    /** The code comes from the sealed mail; it is never printed. */
    const codeOf = async (id: string) => {
      const { rows } = await operator.query(
        'SELECT mensaje_envio_cifrado FROM criterika.desafios_verificacion WHERE id=$1',
        [id],
      );
      return (
        app
          .get(SecurityMailProtection)
          .recoverMail(id, rows[0].mensaje_envio_cifrado) as { code: string }
      ).code;
    };
    const intakeToken = async (correo = EMAIL) => {
      const challenge = await start(correo).expect(202);
      const verified = await request(server())
        .post(`/api/v1/privacy/intake-challenges/${challenge.body.id}/verify`)
        .set('Idempotency-Key', randomUUID())
        .send({ codigo: await codeOf(challenge.body.id) })
        .expect(200);
      return verified.body.intakeToken as string;
    };
    const createExternal = (token: string, key = randomUUID()) =>
      request(server())
        .post('/api/v1/privacy/requests')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key)
        .send(requestBody);
    const upload = (
      caseId: string,
      auth: string,
      file: Buffer = pdf(),
      name = 'evidencia.pdf',
    ) =>
      request(server())
        .post(`/api/v1/privacy/requests/${caseId}/attachments`)
        .set('Authorization', `Bearer ${auth}`)
        .set('Idempotency-Key', randomUUID())
        .attach('archivo', file, name);
    const declaredTooLarge = async (path: string, auth: string) => {
      const srv = server() as Server;
      if (!srv.listening)
        await new Promise<void>((resolve) =>
          srv.listen(0, '127.0.0.1', () => resolve()),
        );
      const { port } = srv.address() as AddressInfo;
      return new Promise<{
        status: number;
        headers: Record<string, unknown>;
        body: { code: string };
      }>((resolve, reject) => {
        const call = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers: {
              authorization: `Bearer ${auth}`,
              'idempotency-key': randomUUID(),
              'content-type': 'multipart/form-data; boundary=limite',
              'content-length': String(11 * 1024 * 1024),
            },
          },
          (res) => {
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: JSON.parse(data),
              }),
            );
          },
        );
        call.on('error', reject);
        call.flushHeaders();
      });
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
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(MEDIA_OBJECTS)
        .useValue(objects)
        .compile();
      app = module.createNestApplication();
      await app.init();
      playerToken = (await issue(PLAYER)).accessToken;
      otherToken = (await issue(OTHER)).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
    });

    it('desafío: 202 no-store con replay, 400 sin clave, 422 correo, 429 con Retry-After en reenvío', async () => {
      const key = randomUUID();
      const first = await start(EMAIL, key).expect(202);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.headers['idempotency-replayed']).toBe('false');
      expect(first.body).toMatchObject({
        id: expect.any(String),
        vigenciaSegundos: 600,
        maximoIntentos: 5,
      });
      const replay = await start(EMAIL, key).expect(202);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(first.body);
      expectProblem(
        await request(server())
          .post('/api/v1/privacy/intake-challenges')
          .send({ correo: EMAIL }),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      expectProblem(await start('no-es-correo'), 422, 'VALIDATION_FAILED');
      const early = await request(server())
        .post(`/api/v1/privacy/intake-challenges/${first.body.id}/resend`)
        .set('Idempotency-Key', randomUUID());
      expectProblem(early, 429, 'RATE_LIMITED');
      expect(Number(early.headers['retry-after'])).toBeGreaterThan(0);
      expectProblem(
        await request(server())
          .post(`/api/v1/privacy/intake-challenges/${randomUUID()}/resend`)
          .set('Idempotency-Key', randomUUID()),
        404,
        'RESOURCE_NOT_FOUND',
      );
    });

    it('verificación: código erróneo 401 sin token; correcto 200 con token de 30 min', async () => {
      const challenge = await start('verifica@example.invalid').expect(202);
      const code = await codeOf(challenge.body.id);
      const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
      const bad = await request(server())
        .post(`/api/v1/privacy/intake-challenges/${challenge.body.id}/verify`)
        .set('Idempotency-Key', randomUUID())
        .send({ codigo: wrong });
      expectProblem(bad, 401, 'CODE_INVALID');
      expect(JSON.stringify(bad.body)).not.toContain(code);
      const ok = await request(server())
        .post(`/api/v1/privacy/intake-challenges/${challenge.body.id}/verify`)
        .set('Idempotency-Key', randomUUID())
        .send({ codigo: code })
        .expect(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.body).toEqual({
        intakeToken: expect.any(String),
        expiresIn: 1800,
      });
    });

    it('solicitudes externas: 401 Bearer sin token o con token de jugador; alta, listado y detalle mínimos', async () => {
      for (const auth of [undefined, playerToken]) {
        const call = request(server()).get('/api/v1/privacy/requests');
        const r = await (auth
          ? call.set('Authorization', `Bearer ${auth}`)
          : call);
        expectProblem(r, 401, 'AUTHENTICATION_REQUIRED');
        expect(r.headers['www-authenticate']).toBe('Bearer');
      }
      const token = await intakeToken('solicitante@example.invalid');
      const key = randomUUID();
      const created = await createExternal(token, key).expect(202);
      expect(created.headers['idempotency-replayed']).toBe('false');
      expect(created.body).toMatchObject({
        id: expect.any(String),
        estado: 'RECIBIDA',
      });
      const replay = await createExternal(token, key).expect(202);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      const list = await request(server())
        .get('/api/v1/privacy/requests?limit=10')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(list.headers['etag']).toBeUndefined();
      expect(list.body.items).toHaveLength(1);
      expect(Object.keys(list.body.items[0]).sort()).toEqual(
        [
          'creadaEn',
          'estado',
          'folio',
          'id',
          'limiteEjecucionEn',
          'limiteRespuestaEn',
          'mensaje',
          'tipo',
        ].sort(),
      );
      await request(server())
        .get(`/api/v1/privacy/requests/${created.body.id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const foreign = await intakeToken('ajena@example.invalid');
      expectProblem(
        await request(server())
          .get(`/api/v1/privacy/requests/${created.body.id}`)
          .set('Authorization', `Bearer ${foreign}`),
        404,
        'RESOURCE_NOT_FOUND',
      );
      expectProblem(
        await request(server())
          .get('/api/v1/privacy/requests?x=1')
          .set('Authorization', `Bearer ${token}`),
        400,
        'INVALID_REQUEST',
      );
    });

    it('adjuntos: canal externo y jugador; 415, 413 y lectura solo por GET /media con la regla de evidencia', async () => {
      const token = await intakeToken('adjunta@example.invalid');
      const external = await createExternal(token).expect(202);
      const fromIntake = await upload(external.body.id, token).expect(201);
      expect(fromIntake.body).toMatchObject({
        tipoContenido: 'application/pdf',
        ancho: null,
      });
      expect(JSON.stringify(fromIntake.body)).not.toMatch(/https?:|privacy\//);
      expectProblem(
        await upload(external.body.id, token, Buffer.from('hola'), 'a.pdf'),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
      // Refused from the declared length, before reading or storing anything.
      const tooBig = await declaredTooLarge(
        `/api/v1/privacy/requests/${external.body.id}/attachments`,
        token,
      );
      expect(tooBig.status).toBe(413);
      expect(tooBig.headers['connection']).toBe('close');
      expect(tooBig.headers['cache-control']).toBe('no-store');
      expect(tooBig.body.code).toBe('PAYLOAD_TOO_LARGE');

      const own = await request(server())
        .post('/api/v1/me/privacy/requests')
        .set('Authorization', `Bearer ${playerToken}`)
        .set('Idempotency-Key', randomUUID())
        .send({
          tipo: 'ACCESO',
          alcance: 'TODOS_MIS_DATOS',
          descripcion: 'Solicito una copia de mis datos personales.',
        })
        .expect(202);
      const fromPlayer = await upload(own.body.id, playerToken).expect(201);
      const read = await request(server())
        .get(`/api/v1/media/${fromPlayer.body.id}`)
        .set('Authorization', `Bearer ${playerToken}`)
        .expect(200);
      expect(read.headers['content-type']).toBe('application/pdf');
      expect(read.headers['cache-control']).toBe('no-store');
      for (const id of [fromPlayer.body.id, fromIntake.body.id])
        expectProblem(
          await request(server())
            .get(`/api/v1/media/${id}`)
            .set('Authorization', `Bearer ${otherToken}`),
          404,
          'RESOURCE_NOT_FOUND',
        );
      expectProblem(
        await upload(own.body.id, otherToken),
        404,
        'RESOURCE_NOT_FOUND',
      );
      expectProblem(
        await upload(own.body.id, token),
        404,
        'RESOURCE_NOT_FOUND',
      );
    });

    it('confirmación de correo: 400 sin clave, 422 mal formada, 401 token ajeno, sin cambios', async () => {
      const before = await operator.query(
        'SELECT correo_normalizado FROM criterika.cuentas WHERE id=$1',
        [PLAYER],
      );
      expectProblem(
        await request(server())
          .post('/api/v1/privacy/email-confirmations')
          .send({ token: 'x'.repeat(40) }),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      expectProblem(
        await request(server())
          .post('/api/v1/privacy/email-confirmations')
          .set('Idempotency-Key', randomUUID())
          .send({ token: '123456' }),
        422,
        'VALIDATION_FAILED',
      );
      expectProblem(
        await request(server())
          .post('/api/v1/privacy/email-confirmations')
          .set('Idempotency-Key', randomUUID())
          .send({ token: `${randomUUID()}.${'A'.repeat(43)}` }),
        401,
        'CODE_INVALID',
      );
      const after = await operator.query(
        'SELECT correo_normalizado FROM criterika.cuentas WHERE id=$1',
        [PLAYER],
      );
      expect(after.rows).toEqual(before.rows);
    });
  },
);
