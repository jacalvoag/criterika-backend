import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AdminOverviewHttpController } from '../src/modules/admin/admin-overview-http.controller.js';
import { AdminOverviewService } from '../src/modules/admin/admin-overview.service.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const identity = {
  id: ADMIN,
  nombre: 'Administrador Uno',
  rol: 'ADMINISTRADOR',
};
const dashboard = {
  jugadores: 3,
  unidadesPublicadas: 1,
  nivelesPublicados: 2,
  sancionesVigentes: 0,
  suspensionesPorVencer: [],
  casosPendientes: 0,
  solicitudesPrivacidadPendientes: 1,
  generadoEn: '2026-11-29T12:00:00.000Z',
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

describe('GET /admin/me y /admin/dashboard (HTTP, servicios simulados)', () => {
  let app: INestApplication;
  const identityFn = vi.fn();
  const dashboardFn = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    identityFn.mockReset().mockResolvedValue({ kind: 'ok', value: identity });
    dashboardFn.mockReset().mockResolvedValue({ kind: 'ok', value: dashboard });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify
      .mockReset()
      .mockResolvedValue(verified(['AUTH_ADMIN', 'ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminOverviewHttpController],
      providers: [
        {
          provide: AdminOverviewService,
          useValue: { identity: identityFn, dashboard: dashboardFn },
        },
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

  const call = (path: 'me' | 'dashboard', query = '') =>
    request(app.getHttpServer())
      .get(`/api/v1/admin/${path}${query}`)
      .set('Authorization', 'Bearer x');
  const common = (r: request.Response) => {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  };

  it('/me: 200 con la identidad exacta de la sesión y sin ETag', async () => {
    const r = await call('me').expect(200);
    expect(r.body).toEqual(identity);
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.headers['etag']).toBeUndefined();
    common(r);
    expect(identityFn).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      r.headers['x-request-id'],
    );
  });

  it('/dashboard: 200 con el resumen y sin ETag', async () => {
    const r = await call('dashboard').expect(200);
    expect(r.body).toEqual(dashboard);
    expect(r.headers['etag']).toBeUndefined();
    common(r);
    expect(dashboardFn).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      r.headers['x-request-id'],
    );
  });

  describe.each([
    ['me', 'AUTH_ADMIN', identityFn],
    ['dashboard', 'ADMIN_MANAGE', dashboardFn],
  ] as const)('%s', (path, permission, service) => {
    it('If-None-Match nunca produce 304', async () => {
      const r = await call(path).set('If-None-Match', '*');
      expect(r.status).toBe(200);
      expect(Object.keys(r.body).length).toBeGreaterThan(0);
    });
    it.each(['?x=1', '?administradorId=other', '?limit=1'])(
      'parámetros de consulta %s: 400 sin consultar (el actor no se elige)',
      async (query) => {
        const r = await call(path, query);
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('INVALID_REQUEST');
        expect(r.headers['www-authenticate']).toBeUndefined();
        common(r);
        expect(service).not.toHaveBeenCalled();
      },
    );
    it('no admite cuerpo', async () => {
      const r = await request(app.getHttpServer())
        .get(`/api/v1/admin/${path}`)
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .send('{"administradorId":"x"}');
      expect(r.status).toBe(400);
      expect(service).not.toHaveBeenCalled();
    });
    it('sesión que deja de ser válida durante la lectura: 401 con Bearer', async () => {
      service.mockResolvedValue({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await call(path);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
      expect(r.headers['www-authenticate']).toBe('Bearer');
      common(r);
    });
    it('sin credencial válida: 401 con Bearer, sin consultar', async () => {
      verify.mockResolvedValue({ ok: false });
      const r = await call(path);
      expect(r.status).toBe(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(service).not.toHaveBeenCalled();
    });
    it(`sin ${permission}: 403 distinto de 401, sin consultar`, async () => {
      verify.mockResolvedValue(
        verified(
          ['AUTH_ADMIN', 'ADMIN_MANAGE'].filter((p) => p !== permission),
        ),
      );
      const r = await call(path);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('OPERATION_FORBIDDEN');
      expect(r.headers['www-authenticate']).toBeUndefined();
      expect(service).not.toHaveBeenCalled();
    });
    it('con otro permiso administrativo pero no el exigido: 403', async () => {
      verify.mockResolvedValue(verified(['ADMIN_AUDIT_READ', 'ADMIN_PRIVACY']));
      expect((await call(path)).status).toBe(403);
      expect(service).not.toHaveBeenCalled();
    });
    it('límite por dirección antes de verificar la sesión: 429', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
      const r = await call(path);
      expect(r.status).toBe(429);
      expect(r.body.code).toBe('RATE_LIMITED');
      expect(r.headers['retry-after']).toBe('17');
      expect(verify).not.toHaveBeenCalled();
      expect(service).not.toHaveBeenCalled();
    });
  });

  it('cada ruta usa su propia operación de límite', async () => {
    await call('me');
    await call('dashboard');
    expect(check.mock.calls.map((c) => c[1])).toEqual([
      'admin_me',
      'admin_dashboard',
    ]);
  });
});
