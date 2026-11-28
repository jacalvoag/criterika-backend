import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  ADMIN_PANEL_ORIGINS,
  AdminSessionHttpController,
} from '../src/modules/auth/admin-session-http.controller.js';
import { AdminRefreshApplication } from '../src/modules/auth/admin-session-refresh-application.js';
import { AdminSessionRefresh } from '../src/modules/auth/admin-session-refresh.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';

const KEY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ORIGIN = 'https://panel.example.invalid';
const OLD = 'O'.repeat(43);
const NEW = 'N'.repeat(43);
const COOKIE = `criterika_admin_refresh=${OLD}`;

describe('Sesion administrativa (HTTP)', () => {
  let app: INestApplication;
  const refresh = vi.fn();
  const logout = vi.fn();
  const check = vi.fn();
  const session = () => ({
    accessToken: 'A'.repeat(40),
    tokenType: 'Bearer',
    accessExpiresIn: 900,
    sessionExpiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
    sessionId: 'sess',
    administrador: { id: 'acc', nombre: 'Admin', rol: 'ADMINISTRADOR' },
    refreshToken: NEW,
  });
  const post = (path: string) =>
    request(app.getHttpServer())
      .post(`/api/v1/admin/auth/${path}`)
      .set('Idempotency-Key', KEY)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Guard', '1')
      .set('Cookie', COOKIE);

  beforeEach(async () => {
    refresh
      .mockReset()
      .mockImplementation(async () => ({
        status: 200,
        body: session(),
        replayed: false,
      }));
    logout.mockReset().mockResolvedValue('closed');
    check.mockReset().mockResolvedValue({ allowed: true });
    const module = await Test.createTestingModule({
      controllers: [AdminSessionHttpController],
      providers: [
        { provide: AdminRefreshApplication, useValue: { refresh } },
        { provide: AdminSessionRefresh, useValue: { logout } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: ADMIN_PANEL_ORIGINS, useValue: [ORIGIN] },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  describe('refresh', () => {
    it('200: nuevo access en JSON y nuevo refresh solo en la cookie', async () => {
      const r = await post('refresh').expect(200);
      expect(refresh).toHaveBeenCalledWith(OLD, KEY, expect.any(String));
      expect(JSON.stringify(r.body)).not.toContain(NEW);
      expect(r.body).toMatchObject({
        tokenType: 'Bearer',
        administrador: { rol: 'ADMINISTRADOR' },
      });
      const cookie = (r.headers['set-cookie'] as unknown as string[])[0];
      expect(cookie).toContain(`criterika_admin_refresh=${NEW}`);
      expect(cookie).toMatch(
        /HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/admin\/auth;/,
      );
      expect(Number(/Max-Age=(\d+)/.exec(cookie)![1])).toBeLessThanOrEqual(
        3 * 3600,
      );
      expect(r.headers['cache-control']).toBe('no-store');
      expect(check).toHaveBeenCalledWith(expect.any(String), 'admin_refresh');
    });
    it.each([
      ['sin Origin', (r: request.Test) => r.unset('Origin')],
      [
        'Origin ajeno',
        (r: request.Test) => r.set('Origin', 'https://otro.example.invalid'),
      ],
      ['sin X-CSRF-Guard', (r: request.Test) => r.unset('X-CSRF-Guard')],
    ])('%s: 403 CSRF_REJECTED sin tocar nada', async (_n, tweak) => {
      const r = await tweak(post('refresh')).expect(403);
      expect(r.body.code).toBe('CSRF_REJECTED');
      expect(refresh).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    });
    it('sin cookie: 401 y cookie expirada', async () => {
      const r = await post('refresh').unset('Cookie').expect(401);
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
      expect(refresh).not.toHaveBeenCalled();
      expect((r.headers['set-cookie'] as unknown as string[])[0]).toMatch(
        /Max-Age=0/,
      );
    });
    it('cookie duplicada: 401', async () => {
      await post('refresh').set('Cookie', `${COOKIE}; ${COOKIE}`).expect(401);
      expect(refresh).not.toHaveBeenCalled();
    });
    it('sin Idempotency-Key: 400', async () => {
      await post('refresh').unset('Idempotency-Key').expect(400);
    });
    it('reutilizacion: 401 y la cookie se expira', async () => {
      refresh.mockResolvedValue({
        status: 401,
        body: { code: 'REFRESH_REUSED' },
        replayed: false,
      });
      const r = await post('refresh').expect(401);
      expect(r.body.code).toBe('REFRESH_REUSED');
      expect((r.headers['set-cookie'] as unknown as string[])[0]).toMatch(
        /Max-Age=0/,
      );
    });
    it('limite excedido: 429', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      const r = await post('refresh').expect(429);
      expect(r.headers['retry-after']).toBe('9');
      expect(refresh).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('204 y la cookie se expira con el mismo Path', async () => {
      const r = await post('logout').expect(204);
      expect(logout).toHaveBeenCalledWith(OLD, expect.any(String));
      const cookie = (r.headers['set-cookie'] as unknown as string[])[0];
      expect(cookie).toBe(
        'criterika_admin_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/admin/auth; Max-Age=0',
      );
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(check).toHaveBeenCalledWith(expect.any(String), 'admin_logout');
    });
    it('no requiere Authorization (access vencido)', async () => {
      await post('logout').unset('Authorization').expect(204);
    });
    it('sesion desconocida o inactiva: 401', async () => {
      logout.mockResolvedValue('rejected');
      const r = await post('logout').expect(401);
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
    });
    it('Origin ajeno: 403 y no cierra nada', async () => {
      await post('logout')
        .set('Origin', 'https://otro.example.invalid')
        .expect(403);
      expect(logout).not.toHaveBeenCalled();
    });
  });

  it('con lista de origenes vacia todo se rechaza', async () => {
    const module = await Test.createTestingModule({
      controllers: [AdminSessionHttpController],
      providers: [
        { provide: AdminRefreshApplication, useValue: { refresh } },
        { provide: AdminSessionRefresh, useValue: { logout } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: ADMIN_PANEL_ORIGINS, useValue: [] },
      ],
    }).compile();
    const closed = module.createNestApplication();
    await closed.init();
    await request(closed.getHttpServer())
      .post('/api/v1/admin/auth/refresh')
      .set('Idempotency-Key', KEY)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Guard', '1')
      .set('Cookie', COOKIE)
      .expect(403);
    await closed.close();
  });
});
