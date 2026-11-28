import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerPasswordChangeService } from '../src/modules/auth/player-password-change.js';
import { PlayerPasswordHttpController } from '../src/modules/auth/player-password-http.controller.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { SessionAuthGuard } from '../src/modules/security/session-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';

const KEY = '77777777-7777-4777-8777-777777777777';
const URL = '/api/v1/me/password';
const BODY = {
  contrasenaActual: 'Actual-segura-2026',
  nuevaContrasena: 'Nueva-segura-2026',
};

describe('PUT /api/v1/me/password (HTTP)', () => {
  let app: INestApplication;
  const change = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    change.mockReset().mockResolvedValue({ kind: 'changed' });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue({
      ok: true,
      player: {
        accountId: 'a',
        sessionId: 's',
        actor: { tipo: 'JUGADOR', actorId: 'a' },
        identityConfirmedAt: null,
      },
    });
    const module = await Test.createTestingModule({
      controllers: [PlayerPasswordHttpController],
      providers: [
        { provide: PlayerPasswordChangeService, useValue: { change } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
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

  const put = () =>
    request(app.getHttpServer())
      .put(URL)
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY);

  it('204 sin cuerpo, sin caché y sin respuesta reproducible', async () => {
    const r = await put().send(BODY).expect(204);
    expect(r.text).toBe('');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'a' }),
      {
        currentPassword: BODY.contrasenaActual,
        newPassword: BODY.nuevaContrasena,
      },
      expect.any(String),
    );
  });

  it.each([
    ['INVALID_CREDENTIALS', 401],
    ['AUTHENTICATION_REQUIRED', 401],
    ['VALIDATION_FAILED', 422],
    ['STATE_CONFLICT', 409],
  ])('%s -> %i sin filtrar contraseñas', async (code, status) => {
    change.mockResolvedValue({ kind: 'rejected', code });
    const r = await put().send(BODY).expect(status);
    expect(r.body.code).toBe(code);
    expect(JSON.stringify(r.body)).not.toContain('segura-2026');
  });

  it('bloqueo por cuenta: 429 con Retry-After', async () => {
    change.mockResolvedValue({
      kind: 'rejected',
      code: 'RATE_LIMITED',
      retryAfterSeconds: 90,
    });
    const r = await put().send(BODY).expect(429);
    expect(r.headers['retry-after']).toBe('90');
  });

  it('límite por IP sin llamar al servicio', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 10 });
    await put().send(BODY).expect(429);
    expect(change).not.toHaveBeenCalled();
  });

  it('sin autenticación: 401 antes de procesar', async () => {
    verify.mockResolvedValue({
      ok: false,
      reason: 'MISSING_CREDENTIALS',
      code: 'AUTHENTICATION_REQUIRED',
    });
    await request(app.getHttpServer())
      .put(URL)
      .set('Idempotency-Key', KEY)
      .send(BODY)
      .expect(401);
    expect(change).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...BODY, extra: 1 }, 422],
    [{ contrasenaActual: BODY.contrasenaActual }, 422],
    [{ ...BODY, nuevaContrasena: 'corta' }, 422],
  ])('cuerpo %j -> %i', async (body, status) => {
    await put().send(body).expect(status);
    expect(change).not.toHaveBeenCalled();
  });

  it.each([undefined, 'no-es-uuid'])('clave %s: 400', async (key) => {
    const req = request(app.getHttpServer())
      .put(URL)
      .set('Authorization', 'Bearer x');
    await (key ? req.set('Idempotency-Key', key) : req).send(BODY).expect(400);
    expect(change).not.toHaveBeenCalled();
  });
});
