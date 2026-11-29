import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AdminLegalHttpController } from '../src/modules/legal/admin-legal-http.controller.js';
import { AdminLegalQueryService } from '../src/modules/legal/admin-legal-query.service.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const DOC = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const document = {
  id: DOC,
  tipo: 'TERMINOS',
  version: 'Borrador ficticio',
  contenidoMarkdown: 'Contenido ficticio '.repeat(5),
  tipoCambio: 'EDITORIAL',
  finalidades: [],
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

describe('GET /admin/legal/documents (HTTP, servicios simulados)', () => {
  let app: INestApplication;
  const list = vi.fn();
  const get = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    list.mockReset().mockResolvedValue({
      kind: 'page',
      page: { items: [document], nextCursor: null },
    });
    get.mockReset().mockResolvedValue({ kind: 'document', document });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminLegalHttpController],
      providers: [
        { provide: AdminLegalQueryService, useValue: { list, get } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: AdminSessionVerifier, useValue: { verify } },
        AdminAuthGuard,
        AdminPermissionGuard,
        RegistrationRateLimitGuard,
        { provide: APP_FILTER, useClass: InvalidRequestFilter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  const read = (query = '') =>
    request(app.getHttpServer())
      .get(`/api/v1/admin/legal/documents${query}`)
      .set('Authorization', 'Bearer x');
  const detail = (id = DOC) =>
    request(app.getHttpServer())
      .get(`/api/v1/admin/legal/documents/${id}`)
      .set('Authorization', 'Bearer x');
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

  describe('listado', () => {
    it('200 con la página, la cuenta del guard y encabezados', async () => {
      const r = await read().expect(200);
      expect(r.body).toEqual({ items: [document], nextCursor: null });
      expect(r.headers['content-type']).toMatch(/application\/json/);
      expect(r.headers['etag']).toBeUndefined();
      common(r);
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: ADMIN }),
        {},
        r.headers['x-request-id'],
      );
    });
    it('pasa los parámetros declarados al servicio', async () => {
      await read('?limit=5&cursor=abc').expect(200);
      expect(list.mock.calls[0][1]).toEqual({
        limit: '5',
        cursor: 'abc',
      });
    });
    it('If-None-Match nunca produce 304', async () => {
      const r = await read().set('If-None-Match', '*');
      expect(r.status).toBe(200);
      expect(r.body.items).toHaveLength(1);
    });
    it.each([
      '?limit=1&limit=2',
      '?cursor=a&cursor=b',
      '?accion=UPDATE',
      '?otro=1',
      '?limit[]=1',
      '?cursor[x]=a',
    ])('parámetros repetidos, anidados o desconocidos %s: 400', async (q) => {
      problem(await read(q), 400, 'INVALID_REQUEST');
      expect(list).not.toHaveBeenCalled();
    });
    it('no admite cuerpo', async () => {
      const r = await request(app.getHttpServer())
        .get('/api/v1/admin/legal/documents')
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .send('{"a":1}');
      problem(r, 400, 'INVALID_REQUEST');
    });
    it.each([
      ['INVALID_CURSOR', 400],
      ['VALIDATION_FAILED', 422],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('rechazo %s del servicio: %i', async (code, status) => {
      list.mockResolvedValue({ kind: 'rejected', code });
      problem(await read(), status, code);
    });
  });

  describe('detalle', () => {
    it('200 con el documento exacto', async () => {
      const r = await detail().expect(200);
      expect(r.body).toEqual(document);
      common(r);
      expect(get).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: ADMIN }),
        DOC,
        r.headers['x-request-id'],
      );
    });
    it('ETag fuerte "v<versión>" y nunca 304 con If-None-Match coincidente o *', async () => {
      const r = await detail().expect(200);
      expect(r.headers['etag']).toBe('"v4"');
      for (const value of ['"v4"', '*', 'W/"v4"']) {
        const c = await detail().set('If-None-Match', value);
        expect(c.status).toBe(200);
        expect(c.body).toEqual(document);
        expect(c.headers['etag']).toBe('"v4"');
      }
    });
    it('el listado no añade ETag', async () => {
      expect((await read()).headers['etag']).toBeUndefined();
    });
    it('identificador no UUID: 400 sin consultar', async () => {
      problem(await detail('no-uuid'), 400, 'INVALID_REQUEST');
      expect(get).not.toHaveBeenCalled();
    });
    it('parámetros de consulta no admitidos', async () => {
      problem(
        await request(app.getHttpServer())
          .get(`/api/v1/admin/legal/documents/${DOC}?x=1`)
          .set('Authorization', 'Bearer x'),
        400,
        'INVALID_REQUEST',
      );
    });
    it('inexistente o vencido: 404 RESOURCE_NOT_FOUND', async () => {
      get.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
      problem(await detail(), 404, 'RESOURCE_NOT_FOUND');
    });
    it('sesión revocada durante la lectura: 401 con Bearer', async () => {
      get.mockResolvedValue({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      problem(await detail(), 401, 'AUTHENTICATION_REQUIRED');
    });
  });

  describe.each([
    ['listado', () => read()],
    ['detalle', () => detail()],
  ])('autenticación y permisos: %s', (_name, call) => {
    it('sin credencial, token de jugador, vencido o revocado: 401', async () => {
      verify.mockResolvedValue({ ok: false });
      const r = await call();
      expect(r.status).toBe(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(list).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });
    it('sin ADMIN_MANAGE: 403 distinto de 401, sin consultar', async () => {
      verify.mockResolvedValue(verified([]));
      const r = await call();
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('OPERATION_FORBIDDEN');
      expect(r.headers['www-authenticate']).toBeUndefined();
      expect(list).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });
    it('límite por dirección antes de verificar la sesión: 429', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
      const r = await call();
      expect(r.status).toBe(429);
      expect(r.body.code).toBe('RATE_LIMITED');
      expect(r.headers['retry-after']).toBe('17');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(verify).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });
  });

  it('cada ruta usa su propia operación de límite', async () => {
    await read();
    await detail();
    const ops = check.mock.calls.map((c) => c[1]);
    expect(ops).toEqual(['admin_legal_list', 'admin_legal_detail']);
  });
});
