import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerLogoutHttpController } from '../src/modules/auth/player-logout-http.controller.js';
import { PlayerLogoutService } from '../src/modules/auth/player-logout.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { SessionAuthGuard } from '../src/modules/security/session-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';

const KEY = '55555555-5555-4555-8555-555555555555';

describe('POST /api/v1/auth/logout (HTTP)', () => {
  let app: INestApplication;
  const logout = vi.fn();
  const verify = vi.fn();

  beforeEach(async () => {
    logout.mockReset().mockResolvedValue(undefined);
    verify.mockReset().mockResolvedValue({
      ok: true,
      player: {
        accountId: 'a',
        sessionId: 's',
        actor: { tipo: 'JUGADOR', actorId: 'a' },
      },
    });
    const module = await Test.createTestingModule({
      controllers: [PlayerLogoutHttpController],
      providers: [
        { provide: PlayerLogoutService, useValue: { logout } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        PlayerAuthGuard,
        SessionAuthGuard,
        {
          provide: AdminSessionVerifier,
          useValue: { verify: async () => ({ ok: false }) },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  it('responde 204 sin cuerpo ni caché y revoca la sesión del token', async () => {
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY)
      .expect(204);
    expect(r.text).toBe('');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('acepta una sesión de administrador y la cierra con contexto de administrador', async () => {
    verify.mockResolvedValue({ ok: false });
    const admin = {
      accountId: 'adm',
      sessionId: 'ses',
      actor: { tipo: 'ADMINISTRADOR', actorId: 'adm' },
      identityConfirmedAt: null,
      permissions: [],
    };
    const module = await Test.createTestingModule({
      controllers: [PlayerLogoutHttpController],
      providers: [
        { provide: PlayerLogoutService, useValue: { logout } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        SessionAuthGuard,
        {
          provide: AdminSessionVerifier,
          useValue: { verify: async () => ({ ok: true, admin }) },
        },
      ],
    }).compile();
    const adminApp = module.createNestApplication();
    await adminApp.init();
    await request(adminApp.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY)
      .expect(204);
    expect(logout).toHaveBeenCalledWith(admin, expect.any(String));
    await adminApp.close();
  });

  it('sin autenticación: 401 problem+json con WWW-Authenticate y sin revocar', async () => {
    verify.mockResolvedValue({
      ok: false,
      reason: 'MISSING_CREDENTIALS',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Idempotency-Key', KEY)
      .expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.body).toMatchObject({
      status: 401,
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(logout).not.toHaveBeenCalled();
  });

  it.each([undefined, 'no-es-uuid'])(
    'clave de idempotencia %s: 400 sin revocar',
    async (key) => {
      const req = request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('Authorization', 'Bearer x');
      const r = await (key ? req.set('Idempotency-Key', key) : req).expect(400);
      expect(r.body.code).toMatch(/INVALID_REQUEST|IDEMPOTENCY_KEY_REQUIRED/);
      expect(logout).not.toHaveBeenCalled();
    },
  );

  it('un fallo interno no filtra detalles', async () => {
    logout.mockRejectedValue(new Error('detalle secreto'));
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY)
      .expect(500);
    expect(r.body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(r.body)).not.toContain('secreto');
  });
});
