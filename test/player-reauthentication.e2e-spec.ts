import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerReauthenticationHttpController } from '../src/modules/auth/player-reauthentication-http.controller.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { SessionReauthentication } from '../src/modules/auth/session-reauthentication.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { SessionAuthGuard } from '../src/modules/security/session-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';

const KEY = '66666666-6666-4666-8666-666666666666';
const URL = '/api/v1/auth/reauthentications';
const PASSWORD = 'Ejemplo-seguro-2026';

describe('POST /api/v1/auth/reauthentications (HTTP)', () => {
  let app: INestApplication;
  const confirm = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    confirm.mockReset().mockResolvedValue({
      kind: 'confirmed',
      confirmadaEn: '2026-11-28T12:00:00.000Z',
      validaHasta: '2026-11-28T12:05:00.000Z',
    });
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
      controllers: [PlayerReauthenticationHttpController],
      providers: [
        { provide: SessionReauthentication, useValue: { confirm } },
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

  const post = () =>
    request(app.getHttpServer())
      .post(URL)
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY);

  it('200 con la ventana de confirmación y sin caché', async () => {
    const r = await post().send({ contrasena: PASSWORD }).expect(200);
    expect(r.body).toEqual({
      confirmadaEn: '2026-11-28T12:00:00.000Z',
      validaHasta: '2026-11-28T12:05:00.000Z',
    });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'a', sessionId: 's' }),
      PASSWORD,
      expect.any(String),
    );
  });

  it('contraseña incorrecta: 401 INVALID_CREDENTIALS sin detalles', async () => {
    confirm.mockResolvedValue({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    const r = await post().send({ contrasena: PASSWORD }).expect(401);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.body.code).toBe('INVALID_CREDENTIALS');
    expect(JSON.stringify(r.body)).not.toContain(PASSWORD);
  });

  it('demasiados fallos de la cuenta: 429 con Retry-After', async () => {
    confirm.mockResolvedValue({
      kind: 'rejected',
      code: 'RATE_LIMITED',
      retryAfterSeconds: 120,
    });
    const r = await post().send({ contrasena: PASSWORD }).expect(429);
    expect(r.headers['retry-after']).toBe('120');
  });

  it('límite por IP: 429 sin consultar la contraseña', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });
    await post().send({ contrasena: PASSWORD }).expect(429);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('sin autenticación: 401 antes de leer la contraseña', async () => {
    verify.mockResolvedValue({
      ok: false,
      reason: 'MISSING_CREDENTIALS',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const r = await request(app.getHttpServer())
      .post(URL)
      .set('Idempotency-Key', KEY)
      .send({ contrasena: PASSWORD })
      .expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    [{ contrasena: 'corta' }, 422],
    [{ contrasena: PASSWORD, extra: 1 }, 422],
    [{}, 422],
  ])('cuerpo %j: %i', async (body, status) => {
    await post().send(body).expect(status);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([undefined, 'no-es-uuid'])('clave %s: 400', async (key) => {
    const req = request(app.getHttpServer())
      .post(URL)
      .set('Authorization', 'Bearer x');
    await (key ? req.set('Idempotency-Key', key) : req)
      .send({ contrasena: PASSWORD })
      .expect(400);
    expect(confirm).not.toHaveBeenCalled();
  });
});
