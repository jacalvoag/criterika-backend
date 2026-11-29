import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { configureBodyParsing } from '../src/modules/legal/admin-legal-draft-body-parser.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_LEGAL_DRAFTS_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const body = (over: Record<string, unknown> = {}) => ({
  tipo: 'AVISO_PRIVACIDAD',
  version: 'borrador-1',
  contenidoMarkdown: UNICODE,
  tipoCambio: 'CONTRACTUAL',
  finalidades: [
    { id: 'ayuda', descripcion: '  Descripción  Ñ 😀  ', necesaria: true },
  ],
  ...over,
});
const UNICODE = `# Título 😀\r\n\r\n  e\u0301 con espacios  \t\n\n${'x'.repeat(40)} `;
const BASE_URL = '/api/v1/admin/legal/documents';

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
  'borradores legales administrativos con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const get = (path: string, token = adminToken) =>
      request(app.getHttpServer())
        .get(`${BASE_URL}${path}`)
        .set('Authorization', `Bearer ${token}`);
    const post = (
      payload: unknown = body(),
      options: { key?: string | null; token?: string } = {},
    ) => {
      const { key = randomUUID(), token = adminToken } = options;
      let r = request(app.getHttpServer())
        .post(BASE_URL)
        .set('Authorization', `Bearer ${token}`);
      if (key !== null) r = r.set('Idempotency-Key', key);
      return r.send(payload as object);
    };
    const put = (
      id: string,
      payload: unknown = body(),
      options: { key?: string | null; ifMatch?: string | null } = {},
    ) => {
      const { key = randomUUID(), ifMatch = '"v1"' } = options;
      let r = request(app.getHttpServer())
        .put(`${BASE_URL}/${id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      if (key !== null) r = r.set('Idempotency-Key', key);
      if (ifMatch !== null) r = r.set('If-Match', ifMatch);
      return r.send(payload as object);
    };
    const snapshot = async () =>
      Promise.all(
        [
          'versiones_documentos_legales',
          'documento_finalidades',
          'finalidades',
          'aceptaciones_legales',
          'controles_idempotencia',
          'eventos_auditoria',
          'estados_tareas',
        ].map(
          async (t) =>
            (await operator.query(`SELECT * FROM criterika."${t}" ORDER BY 1`))
              .rows,
        ),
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
      // The address limiter is process-local and counts every request, valid or
      // not; the other cases use a permissive one and the limit has its own app.
      const module = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(REGISTRATION_RATE_LIMITER)
        .useValue({ check: async () => ({ allowed: true as const }) })
        .compile();
      app = module.createNestApplication();
      configureBodyParsing(app);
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

    const count = async (table: string) =>
      (
        await operator.query(
          `SELECT count(*)::int AS n FROM criterika."${table}"`,
        )
      ).rows[0].n as number;
    const common = (r: request.Response) => {
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    };

    it('POST crea el borrador: 201, ETag, sin replay, y los GET de la consulta lo ven igual', async () => {
      const r = await post().expect(201);
      common(r);
      expect(r.headers['etag']).toBe('"v1"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['content-type']).toMatch(/application\/json/);
      expect(Object.keys(r.body).sort()).toEqual([
        'contenidoMarkdown',
        'finalidades',
        'id',
        'publicadoEn',
        'sha256',
        'tipo',
        'tipoCambio',
        'version',
        'versionRecurso',
      ]);
      expect(r.body).toMatchObject({
        publicadoEn: null,
        sha256: null,
        versionRecurso: 1,
        contenidoMarkdown: UNICODE,
      });
      const detail = await get(`/${r.body.id}`).expect(200);
      expect(detail.body).toEqual(r.body);
      expect(detail.headers['etag']).toBe('"v1"');
      const list = await get('').expect(200);
      expect(list.body.items.map((i: { id: string }) => i.id)).toContain(
        r.body.id,
      );
      for (const value of ['"v1"', '*']) {
        const c = await post(body({ version: `cond-${value.length}` })).set(
          'If-None-Match',
          value,
        );
        expect(c.status).toBe(201);
      }
    });

    it('replay de POST: mismo estado, cuerpo y ETag, sin escribir ni auditar', async () => {
      const key = randomUUID();
      const first = await post(body({ version: 'replay-1' }), { key }).expect(
        201,
      );
      const before = await snapshot();
      const replay = await post(body({ version: 'replay-1' }), { key }).expect(
        201,
      );
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.headers['etag']).toBe('"v1"');
      expect(replay.body).toEqual(first.body);
      expect(await snapshot()).toEqual(before);
    });

    it('PUT reemplaza: 200 y ETag nuevo; el replay devuelve la respuesta original aunque haya otra edición', async () => {
      const created = await post(body({ version: 'put-1' })).expect(201);
      const key = randomUUID();
      const next = body({
        version: 'put-1',
        contenidoMarkdown: `Reemplazo ficticio ${'r'.repeat(60)}`,
        finalidades: [],
        tipo: 'AVISO_PRIVACIDAD',
        tipoCambio: 'EDITORIAL',
      });
      const r = await put(created.body.id, next, { key }).expect(200);
      common(r);
      expect(r.headers['etag']).toBe('"v2"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.body).toMatchObject({
        id: created.body.id,
        versionRecurso: 2,
        tipoCambio: 'EDITORIAL',
        finalidades: [],
      });
      await put(
        created.body.id,
        { ...next, contenidoMarkdown: `Otra edición ${'o'.repeat(60)}` },
        { ifMatch: '"v2"' },
      ).expect(200);
      const before = await snapshot();
      const replay = await put(created.body.id, next, { key }).expect(200);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.headers['etag']).toBe('"v2"');
      expect(replay.body).toEqual(r.body);
      expect(await snapshot()).toEqual(before);
    });

    it('errores de precondición, existencia, estado, etiqueta y clave', async () => {
      const created = await post(body({ version: 'err-1' })).expect(201);
      const id = created.body.id as string;
      const before = await snapshot();
      const problem = (r: request.Response, status: number, code: string) => {
        expect(r.status).toBe(status);
        expect(r.headers['content-type']).toMatch(/problem\+json/);
        expect(r.body.code).toBe(code);
        common(r);
      };
      problem(
        await put(id, body(), { ifMatch: null }),
        428,
        'IF_MATCH_REQUIRED',
      );
      for (const v of ['W/"v1"', '*', '"v1", "v2"', '"v0"'])
        problem(await put(id, body(), { ifMatch: v }), 400, 'INVALID_REQUEST');
      problem(
        await put(id, body({ version: 'err-1' }), { ifMatch: '"v7"' }),
        412,
        'VERSION_CONFLICT',
      );
      problem(
        await put(id, body({ version: 'err-1' }), {
          ifMatch: '"v99999999999999999999999999"',
        }),
        412,
        'VERSION_CONFLICT',
      );
      problem(await put(randomUUID(), body()), 404, 'RESOURCE_NOT_FOUND');
      problem(await put('no-uuid', body()), 400, 'INVALID_REQUEST');
      problem(
        await put(id, body(), { key: null }),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      problem(
        await post(body(), { key: null }),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      problem(await post(body({ version: 'err-1' })), 409, 'STATE_CONFLICT');
      problem(
        await put('00000000-0000-4000-8000-000000000101', body(), {
          ifMatch: '"v1"',
        }),
        409,
        'STATE_CONFLICT',
      );
      problem(await post(body({ tipo: 'OTRO' })), 422, 'VALIDATION_FAILED');
      problem(await post(body({ id })), 400, 'INVALID_REQUEST');
      const key = randomUUID();
      await post(body({ version: 'reuse-1' }), { key }).expect(201);
      problem(
        await post(body({ version: 'reuse-2' }), { key }),
        409,
        'IDEMPOTENCY_KEY_REUSED',
      );
      const putKey = randomUUID();
      await put(id, body({ version: 'err-1' }), { key: putKey }).expect(200);
      problem(
        await put(id, body({ version: 'err-1' }), {
          key: putKey,
          ifMatch: '"v2"',
        }),
        409,
        'IDEMPOTENCY_KEY_REUSED',
      );
      expect(await count('versiones_documentos_legales')).toBe(
        (before[0] as unknown[]).length + 1,
      );
      expect(await count('aceptaciones_legales')).toBe(0);
    });

    it('sin sesión, cookie, jugador, vencida, revocada o administrador deshabilitado: 401 sin escrituras', async () => {
      const expired = await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app
            .get(AdminSessionsService)
            .issueForAdmin(tx, ADMIN, new Date(Date.now() - 24 * 3600 * 1000)),
        );
      const revoked = await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [revoked.sessionId],
      );
      const before = await snapshot();
      const responses = [
        await request(app.getHttpServer()).post(BASE_URL).send(body()),
        await request(app.getHttpServer())
          .put(`${BASE_URL}/${randomUUID()}`)
          .send(body()),
        await post(body(), { token: playerToken }),
        await post(body(), { token: 'basura' }),
        await post(body(), { token: expired.accessToken }),
        await post(body(), { token: revoked.accessToken }),
        await request(app.getHttpServer())
          .post(BASE_URL)
          .set('Cookie', 'sesion=abc')
          .send(body()),
      ];
      await operator.query(
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        [ADMIN],
      );
      let disabled: unknown[][] = [];
      try {
        const beforeDisabled = await snapshot();
        responses.push(await post(body()));
        disabled = await snapshot();
        expect(disabled).toEqual(beforeDisabled);
      } finally {
        await operator.query(
          "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
          [ADMIN],
        );
      }
      for (const r of responses) {
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
      }
      // The operator's own account update is audited; every legal table is unchanged.
      const withoutAudit = (rows: unknown[][]) =>
        rows.filter((_, i) => i !== 5);
      expect(withoutAudit(await snapshot())).toEqual(withoutAudit(before));
      expect(adminSession).toBeTruthy();
    });

    it('cuerpo máximo contractual con caracteres de varios bytes: 201; cuerpo excesivo: 413; el resto de la API conserva su límite', async () => {
      const max = body({
        version: 'maximo',
        contenidoMarkdown: '😀'.repeat(100000),
        finalidades: Array.from({ length: 30 }, (_, i) => ({
          id: `codigo_${String(i).padStart(2, '0')}0`,
          descripcion: '😀'.repeat(2000),
          necesaria: true,
        })),
      });
      expect(Buffer.byteLength(JSON.stringify(max))).toBeGreaterThan(600_000);
      const r = await post(max);
      expect(r.status).toBe(201);
      expect(Array.from(r.body.contenidoMarkdown as string)).toHaveLength(
        100000,
      );
      expect(r.body.finalidades).toHaveLength(30);
      const over = await post(
        body({ contenidoMarkdown: 'x'.repeat(2 * 1024 * 1024 + 1024) }),
      );
      expect(over.status).toBe(413);
      const other = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ correo: 'x'.repeat(150 * 1024) }));
      expect(other.status).toBe(413);
    });

    it('cuerpo excesivo en POST y PUT, con y sin credencial: 413 problem+json sin transacción ni auditoría', async () => {
      const excess = JSON.stringify(
        body({ contenidoMarkdown: 'secreto-del-cuerpo'.repeat(130000) }),
      );
      expect(Buffer.byteLength(excess)).toBeGreaterThan(2 * 1024 * 1024);
      const before = await snapshot();
      const send = (
        method: 'post' | 'put',
        token: string | null,
      ): Promise<request.Response> => {
        const path =
          method === 'post' ? BASE_URL : `${BASE_URL}/${randomUUID()}`;
        let r = request(app.getHttpServer())
          [method](path)
          .set('Content-Type', 'application/json')
          .set('Idempotency-Key', randomUUID());
        if (method === 'put') r = r.set('If-Match', '"v1"');
        if (token) r = r.set('Authorization', `Bearer ${token}`);
        return Promise.resolve(r.send(excess));
      };
      const seen = new Set<string>();
      for (const method of ['post', 'put'] as const)
        for (const token of [adminToken, null, 'basura', playerToken]) {
          const r = await send(method, token);
          expect(r.status).toBe(413);
          expect(r.headers['content-type']).toMatch(
            /application\/problem\+json/,
          );
          expect(r.headers['cache-control']).toBe('no-store');
          expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
          expect(r.body.code).toBe('PAYLOAD_TOO_LARGE');
          expect(r.body.status).toBe(413);
          expect(r.body.requestId).toBe(r.headers['x-request-id']);
          expect(JSON.stringify(r.body)).not.toContain('secreto');
          expect(r.headers['www-authenticate']).toBeUndefined();
          seen.add(r.headers['x-request-id'] as string);
        }
      expect(seen.size).toBe(8);
      expect(await snapshot()).toEqual(before);
    });

    it('JSON mal formado: 400 sin citar el cuerpo', async () => {
      const r = await request(app.getHttpServer())
        .post(BASE_URL)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', randomUUID())
        .set('Content-Type', 'application/json')
        .send('{"tipo": secreto-del-cuerpo');
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).not.toContain('secreto');
    });

    it('límite de 20 solicitudes por minuto y dirección, por operación y antes de autenticar', async () => {
      const limitedApp = (
        await Test.createTestingModule({ imports: [AppModule] }).compile()
      ).createNestApplication();
      configureBodyParsing(limitedApp);
      await limitedApp.init();
      try {
        const send = (method: 'post' | 'put', path: string) =>
          request(limitedApp.getHttpServer())
            [method](path)
            .set('Idempotency-Key', randomUUID())
            .send(body());
        let allowed = 0;
        let limited: request.Response | undefined;
        for (let n = 0; n < 40 && !limited; n++) {
          const r = await send('post', BASE_URL);
          if (r.status === 429) limited = r;
          else {
            expect(r.status).toBe(401);
            allowed++;
          }
        }
        expect(allowed).toBe(20);
        expect(limited!.body.code).toBe('RATE_LIMITED');
        expect(Number(limited!.headers['retry-after'])).toBeGreaterThan(0);
        expect(limited!.headers['www-authenticate']).toBeUndefined();
        // PUT y GET llevan su propio contador.
        expect((await send('put', `${BASE_URL}/${randomUUID()}`)).status).toBe(
          401,
        );
        expect(
          (await request(limitedApp.getHttpServer()).get(BASE_URL)).status,
        ).toBe(401);
      } finally {
        await limitedApp.close();
      }
    });
  },
);
