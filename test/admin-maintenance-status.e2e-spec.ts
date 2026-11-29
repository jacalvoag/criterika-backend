import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';
import { MaintenanceHttpController } from '../src/modules/system/maintenance-http.controller.js';
import { MaintenanceQueryService } from '../src/modules/system/maintenance-query.service.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const status = {
  tareas: [
    'INTENTOS',
    'DEPURACION',
    'INCONSISTENCIAS',
    'INACTIVIDAD',
    'ELIMINACIONES',
  ].map((nombre) => ({
    nombre,
    ultimaEjecucionEn: null,
    ultimoExitoEn: null,
    estado: 'PENDIENTE',
    pendientes: 0,
    codigoError: null,
  })),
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
const PATH = '/api/v1/admin/maintenance/status';

describe('GET /admin/maintenance/status (HTTP, servicios simulados)', () => {
  let app: INestApplication;
  const get = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    get.mockReset().mockResolvedValue({ kind: 'status', status });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_AUDIT_READ']));
    const module = await Test.createTestingModule({
      controllers: [MaintenanceHttpController],
      providers: [
        { provide: MaintenanceQueryService, useValue: { get } },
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

  const call = (query = '') =>
    request(app.getHttpServer())
      .get(`${PATH}${query}`)
      .set('Authorization', 'Bearer x');

  it('200 con las cinco tareas, encabezados y sin ETag', async () => {
    const r = await call().expect(200);
    expect(r.body).toEqual(status);
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers['etag']).toBeUndefined();
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      r.headers['x-request-id'],
    );
  });
  it('If-None-Match: * nunca produce 304', async () => {
    const r = await call().set('If-None-Match', '*');
    expect(r.status).toBe(200);
    expect(r.body.tareas).toHaveLength(5);
  });
  it.each(['?x=1', '?x=1&x=2', '?a[b]=1', '?cursor=abc'])(
    'parámetros %s: 400 sin consultar',
    async (q) => {
      const r = await call(q);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('INVALID_REQUEST');
      expect(r.headers['content-type']).toMatch(/problem\+json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(get).not.toHaveBeenCalled();
    },
  );
  it('no admite cuerpo', async () => {
    const r = await request(app.getHttpServer())
      .get(PATH)
      .set('Authorization', 'Bearer x')
      .set('Content-Type', 'application/json')
      .send('{"a":1}');
    expect(r.status).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });
  it('sesión revocada durante la lectura: 401 con Bearer', async () => {
    get.mockResolvedValue({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const r = await call();
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['content-type']).toMatch(/problem\+json/);
  });
  it('sin credencial, token de jugador, vencido o revocado: 401', async () => {
    verify.mockResolvedValue({ ok: false });
    const r = await call();
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(get).not.toHaveBeenCalled();
  });
  it('sin ADMIN_AUDIT_READ: 403 sin desafío Bearer', async () => {
    verify.mockResolvedValue(verified([]));
    const r = await call();
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('OPERATION_FORBIDDEN');
    expect(r.headers['www-authenticate']).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });
  it('límite antes del verificador y del servicio: 429 con Retry-After', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
    const r = await call();
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('RATE_LIMITED');
    expect(r.headers['retry-after']).toBe('17');
    expect(verify).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(check.mock.calls[0][1]).toBe('maintenance_status');
  });
  it('un fallo interno responde 500 sanitizado', async () => {
    get.mockRejectedValue(
      new Error('relation "criterika.estados_tareas" password=secreto'),
    );
    const r = await call();
    expect(r.status).toBe(500);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(r.body)).not.toMatch(/estados_tareas|secreto|at /);
    expect(r.body.tareas).toBeUndefined();
  });
});
