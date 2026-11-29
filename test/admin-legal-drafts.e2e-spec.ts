import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { configureBodyParsing } from '../src/modules/legal/admin-legal-draft-body-parser.js';
import { AdminLegalDraftHttpController } from '../src/modules/legal/admin-legal-draft-http.controller.js';
import { AdminLegalDraftService } from '../src/modules/legal/admin-legal-draft.service.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const DOC = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const KEY = '7b7d4c5e-9b0a-4a55-8a3e-2f1d0c9b8a71';
const BASE = '/api/v1/admin/legal/documents';
const body = () => ({
  tipo: 'AVISO_PRIVACIDAD',
  version: 'borrador ficticio',
  contenidoMarkdown: 'Contenido ficticio '.repeat(5),
  tipoCambio: 'CONTRACTUAL',
  finalidades: [
    { id: 'analitica_basica', descripcion: 'Descripción', necesaria: true },
  ],
});
const view = {
  id: DOC,
  ...body(),
  publicadoEn: null,
  sha256: null,
  versionRecurso: 4,
};
const verified = (permissions: string[]) => ({
  ok: true,
  admin: {
    accountId: ADMIN,
    sessionId: 's1',
    actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
    identityConfirmedAt: null,
    permissions,
  },
});

describe('POST y PUT de borradores legales (HTTP, servicios simulados)', () => {
  let app: INestApplication;
  const create = vi.fn();
  const replace = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();
  const saved = (status: 200 | 201, replayed = false) => ({
    kind: 'saved',
    status,
    document: view,
    replayed,
  });

  beforeEach(async () => {
    create.mockReset().mockResolvedValue(saved(201));
    replace.mockReset().mockResolvedValue(saved(200));
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminLegalDraftHttpController],
      providers: [
        { provide: AdminLegalDraftService, useValue: { create, replace } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: AdminSessionVerifier, useValue: { verify } },
        AdminAuthGuard,
        AdminPermissionGuard,
        RegistrationRateLimitGuard,
        { provide: APP_FILTER, useClass: InvalidRequestFilter },
      ],
    }).compile();
    app = module.createNestApplication();
    configureBodyParsing(app);
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  const post = (payload: unknown = body(), key: string | null = KEY) => {
    const r = request(app.getHttpServer())
      .post(BASE)
      .set('Authorization', 'Bearer x');
    return (key === null ? r : r.set('Idempotency-Key', key)).send(
      payload as object,
    );
  };
  const put = (
    payload: unknown = body(),
    options: { id?: string; ifMatch?: string | null; key?: string | null } = {},
  ) => {
    const { id = DOC, ifMatch = '"v3"', key = KEY } = options;
    let r = request(app.getHttpServer())
      .put(`${BASE}/${id}`)
      .set('Authorization', 'Bearer x');
    if (key !== null) r = r.set('Idempotency-Key', key);
    if (ifMatch !== null) r = r.set('If-Match', ifMatch);
    return r.send(payload as object);
  };
  const common = (r: request.Response) => {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  };
  const problem = (r: request.Response, status: number, code: string) => {
    expect(r.status).toBe(status);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.body.code).toBe(code);
    common(r);
    if (status === 401) expect(r.headers['www-authenticate']).toBe('Bearer');
    else expect(r.headers['www-authenticate']).toBeUndefined();
  };

  describe('POST', () => {
    it('201 con el documento exacto, ETag y marca de replay', async () => {
      const r = await post().expect(201);
      expect(r.body).toEqual(view);
      expect(r.headers['content-type']).toMatch(/application\/json/);
      expect(r.headers['etag']).toBe('"v4"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      common(r);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: ADMIN, sessionId: 's1' }),
        {
          draft: body(),
          key: KEY,
          requestId: r.headers['x-request-id'],
        },
      );
    });

    it('replay: conserva 201, el ETag original y marca true', async () => {
      create.mockResolvedValue(saved(201, true));
      const r = await post().expect(201);
      expect(r.headers['idempotency-replayed']).toBe('true');
      expect(r.headers['etag']).toBe('"v4"');
    });

    it('If-None-Match coincidente o * no produce 304', async () => {
      for (const value of ['"v4"', '*']) {
        const r = await post().set('If-None-Match', value);
        expect(r.status).toBe(201);
        expect(r.body).toEqual(view);
      }
    });

    it('sin clave: 400 IDEMPOTENCY_KEY_REQUIRED; clave inválida: 400', async () => {
      problem(await post(body(), null), 400, 'IDEMPOTENCY_KEY_REQUIRED');
      problem(await post(body(), 'no-uuid'), 400, 'INVALID_REQUEST');
      expect(create).not.toHaveBeenCalled();
    });

    it('estructura incorrecta: 400; valores fuera de reglas: 422; no llegan al servicio', async () => {
      problem(await post({ ...body(), id: DOC }), 400, 'INVALID_REQUEST');
      problem(await post([]), 400, 'INVALID_REQUEST');
      problem(
        await post({ ...body(), tipo: 'OTRO' }),
        422,
        'VALIDATION_FAILED',
      );
      problem(
        await post({ ...body(), contenidoMarkdown: 'corto' }),
        422,
        'VALIDATION_FAILED',
      );
      expect(create).not.toHaveBeenCalled();
    });

    it('JSON mal formado: 400 sin citar el cuerpo; sin cuerpo JSON: 400', async () => {
      const r = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', 'Bearer x')
        .set('Idempotency-Key', KEY)
        .set('Content-Type', 'application/json')
        .send('{"tipo": secreto-del-cuerpo');
      problem(r, 400, 'INVALID_REQUEST');
      expect(JSON.stringify(r.body)).not.toContain('secreto');
      const plain = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', 'Bearer x')
        .set('Idempotency-Key', KEY)
        .set('Content-Type', 'text/plain')
        .send('x');
      problem(plain, 400, 'INVALID_REQUEST');
    });

    it('parámetros de consulta no admitidos: 400', async () => {
      problem(
        await request(app.getHttpServer())
          .post(`${BASE}?x=1`)
          .set('Authorization', 'Bearer x')
          .set('Idempotency-Key', KEY)
          .send(body()),
        400,
        'INVALID_REQUEST',
      );
    });

    it.each([
      ['STATE_CONFLICT', 409],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('rechazo %s del servicio: %i', async (code, status) => {
      create.mockResolvedValue({ kind: 'rejected', code });
      const r = await post();
      problem(r, status, code);
      if (code === 'REQUEST_IN_PROGRESS')
        expect(r.headers['retry-after']).toBe('1');
      else expect(r.headers['retry-after']).toBeUndefined();
      expect(r.headers['idempotency-replayed']).toBeUndefined();
    });

    it('acepta el cuerpo máximo con caracteres de varios bytes (más de 100 KB)', async () => {
      const max = { ...body(), contenidoMarkdown: '😀'.repeat(100000) };
      const r = await post(max);
      expect(r.status).toBe(201);
      expect(create.mock.calls[0]![1].draft.contenidoMarkdown).toHaveLength(
        200000,
      );
    });

    it('un cuerpo excesivo se rechaza con 413 antes del servicio', async () => {
      const r = await post({
        ...body(),
        contenidoMarkdown: 'x'.repeat(2 * 1024 * 1024 + 10),
      });
      problem(r, 413, 'PAYLOAD_TOO_LARGE');
      expect(r.body.requestId).toBe(r.headers['x-request-id']);
      expect(JSON.stringify(r.body)).not.toContain('xxxxxxxxxx');
      expect(create).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
      const putExcess = await put({
        ...body(),
        contenidoMarkdown: 'x'.repeat(2 * 1024 * 1024 + 10),
      });
      problem(putExcess, 413, 'PAYLOAD_TOO_LARGE');
      expect(replace).not.toHaveBeenCalled();
    });

    it('un cuerpo menor al límite pero fuera de regla es 422', async () => {
      const r = await post({
        ...body(),
        contenidoMarkdown: 'x'.repeat(100001),
      });
      problem(r, 422, 'VALIDATION_FAILED');
    });
  });

  describe('PUT', () => {
    it('200 con el documento exacto, ETag y marca de replay', async () => {
      const r = await put().expect(200);
      expect(r.body).toEqual(view);
      expect(r.headers['etag']).toBe('"v4"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      common(r);
      expect(replace).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: ADMIN }),
        {
          id: DOC,
          draft: body(),
          expectedVersion: 3n,
          key: KEY,
          requestId: r.headers['x-request-id'],
        },
      );
    });

    it('replay devuelve 200 con ETag original y true', async () => {
      replace.mockResolvedValue(saved(200, true));
      const r = await put().expect(200);
      expect(r.headers['idempotency-replayed']).toBe('true');
    });

    it('acepta UUID en mayúsculas y lo pasa en minúsculas', async () => {
      await put(body(), { id: DOC.toUpperCase() }).expect(200);
      expect(replace.mock.calls[0]![1].id).toBe(DOC);
    });

    it('sin If-Match: 428 IF_MATCH_REQUIRED', async () => {
      problem(await put(body(), { ifMatch: null }), 428, 'IF_MATCH_REQUIRED');
      expect(replace).not.toHaveBeenCalled();
    });

    it.each(['W/"v3"', '*', '"v3", "v4"', '"v0"', '"v03"', '"3"', 'v3'])(
      'If-Match mal formado %s: 400',
      async (value) => {
        problem(await put(body(), { ifMatch: value }), 400, 'INVALID_REQUEST');
        expect(replace).not.toHaveBeenCalled();
      },
    );

    it('versión enorme llega como bigint exacto', async () => {
      await put(body(), {
        ifMatch: '"v99999999999999999999999999"',
      }).expect(200);
      expect(replace.mock.calls[0]![1].expectedVersion).toBe(
        99999999999999999999999999n,
      );
    });

    it('sin clave: 400; identificador no UUID: 400', async () => {
      problem(
        await put(body(), { key: null }),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      problem(await put(body(), { id: 'no-uuid' }), 400, 'INVALID_REQUEST');
      expect(replace).not.toHaveBeenCalled();
    });

    it('cuerpo con campos del servidor o parcial: 400; fuera de reglas: 422', async () => {
      problem(
        await put({ ...body(), versionRecurso: 3 }),
        400,
        'INVALID_REQUEST',
      );
      const { finalidades: _omit, ...partial } = body();
      problem(await put(partial), 400, 'INVALID_REQUEST');
      problem(
        await put({ ...body(), tipoCambio: 'X' }),
        422,
        'VALIDATION_FAILED',
      );
    });

    it.each([
      ['RESOURCE_NOT_FOUND', 404],
      ['VERSION_CONFLICT', 412],
      ['STATE_CONFLICT', 409],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('rechazo %s del servicio: %i', async (code, status) => {
      replace.mockResolvedValue({ kind: 'rejected', code });
      const r = await put();
      problem(r, status, code);
      if (code === 'REQUEST_IN_PROGRESS')
        expect(r.headers['retry-after']).toBe('1');
    });

    it('If-None-Match no produce 304', async () => {
      const r = await put().set('If-None-Match', '*');
      expect(r.status).toBe(200);
    });
  });

  describe.each([
    ['POST', () => post()],
    ['PUT', () => put()],
  ])('autenticación, permisos y límite: %s', (_name, call) => {
    it('sin sesión de administrador (incluye jugador): 401 con Bearer', async () => {
      verify.mockResolvedValue({ ok: false });
      const r = await call();
      problem(r, 401, 'AUTHENTICATION_REQUIRED');
      expect(create).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });

    it('sin ADMIN_MANAGE: 403 distinto de 401, sin ejecutar', async () => {
      verify.mockResolvedValue(verified([]));
      const r = await call();
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('OPERATION_FORBIDDEN');
      expect(r.headers['www-authenticate']).toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });

    it('límite por dirección antes de verificar la sesión: 429 con Retry-After', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
      const r = await call();
      expect(r.status).toBe(429);
      expect(r.body.code).toBe('RATE_LIMITED');
      expect(r.headers['retry-after']).toBe('17');
      expect(verify).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });
  });

  it('cada ruta usa su propia operación de límite', async () => {
    await post();
    await put();
    expect(check.mock.calls.map((c) => c[1])).toEqual([
      'admin_legal_draft_create',
      'admin_legal_draft_replace',
    ]);
  });
});
