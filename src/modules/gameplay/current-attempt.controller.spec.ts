import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerEconomyRateLimitGuard } from '../economy/player-economy-rate-limit.guard.js';
import { PLAYER_ECONOMY_RATE_LIMITER } from '../economy/player-economy-rate-limiter.js';
import { PlayerAuthGuard } from '../security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../security/player-session-verifier.js';
import { CurrentAttemptController } from './current-attempt.controller.js';
import { CurrentAttemptService } from './current-attempt.service.js';

describe('GET /me/attempts/current', () => {
  let app: INestApplication;
  const player = {
    accountId: 'player',
    sessionId: 'session',
    actor: { tipo: 'JUGADOR', actorId: 'player' },
    identityConfirmedAt: null,
  };
  const verifier = { verify: vi.fn() };
  const limiter = { check: vi.fn() };
  const service = { get: vi.fn() };
  beforeEach(async () => {
    vi.clearAllMocks();
    verifier.verify.mockResolvedValue({ ok: true, player });
    limiter.check.mockResolvedValue({ allowed: true });
    service.get.mockResolvedValue({ kind: 'current', intento: null });
    const module = await Test.createTestingModule({
      controllers: [CurrentAttemptController],
      providers: [
        PlayerAuthGuard,
        PlayerEconomyRateLimitGuard,
        { provide: PlayerSessionVerifier, useValue: verifier },
        { provide: CurrentAttemptService, useValue: service },
        { provide: PLAYER_ECONOMY_RATE_LIMITER, useValue: limiter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  it('responde sin almacenamiento y usa la identidad autenticada', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/me/attempts/current')
      .set('Authorization', 'Bearer valido')
      .expect(200);
    expect(response.body).toEqual({ intento: null });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(service.get).toHaveBeenCalledWith(player);
    expect(limiter.check).toHaveBeenCalledWith(
      expect.any(String),
      'attempt_current',
    );
  });
  it('rechaza una sesión revocada durante la lectura', async () => {
    service.get.mockResolvedValue({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const response = await request(app.getHttpServer())
      .get('/api/v1/me/attempts/current')
      .expect(401);
    expect(response.body.code).toBe('AUTHENTICATION_REQUIRED');
    expect(response.headers['www-authenticate']).toBe('Bearer');
  });
  it('rechaza parámetros no declarados', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/me/attempts/current?player=otro')
      .expect(400);
    expect(service.get).not.toHaveBeenCalled();
  });
  it('rechaza sin llegar al servicio si no hay autenticación', async () => {
    verifier.verify.mockResolvedValue({
      ok: false,
      code: 'AUTHENTICATION_REQUIRED',
    });
    await request(app.getHttpServer())
      .get('/api/v1/me/attempts/current')
      .expect(401);
    expect(service.get).not.toHaveBeenCalled();
  });
});
