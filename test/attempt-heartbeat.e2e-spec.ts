import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AttemptHeartbeatController } from '../src/modules/gameplay/attempt-heartbeat.controller.js';
import { AttemptHeartbeatService } from '../src/modules/gameplay/attempt-heartbeat.service.js';
import { PlayerEconomyRateLimitGuard } from '../src/modules/economy/player-economy-rate-limit.guard.js';
import { PLAYER_ECONOMY_RATE_LIMITER } from '../src/modules/economy/player-economy-rate-limiter.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';

const id = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const player = {
  accountId: 'player',
  sessionId: 'session',
  actor: { tipo: 'JUGADOR', actorId: 'player' },
  identityConfirmedAt: null,
};

describe('heartbeat HTTP', () => {
  let app: INestApplication;
  const execute = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();
  beforeEach(async () => {
    execute
      .mockReset()
      .mockResolvedValue({
        kind: 'heartbeat',
        heartbeat: { intentoId: id, estado: 'EN_CURSO' },
      });
    verify.mockReset().mockResolvedValue({ ok: true, player });
    check.mockReset().mockResolvedValue({ allowed: true });
    const module = await Test.createTestingModule({
      controllers: [AttemptHeartbeatController],
      providers: [
        { provide: AttemptHeartbeatService, useValue: { execute } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        { provide: PLAYER_ECONOMY_RATE_LIMITER, useValue: { check } },
        PlayerAuthGuard,
        PlayerEconomyRateLimitGuard,
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });
  const post = (path = id) =>
    request(app.getHttpServer())
      .post(`/api/v1/attempts/${path}/heartbeats`)
      .set('Authorization', 'Bearer test');
  it('renueva usando identidad autenticada, UUID normalizado y no-store', async () => {
    const response = await post(id.toUpperCase()).expect(200);
    expect(response.body).toEqual({ intentoId: id, estado: 'EN_CURSO' });
    expect(execute).toHaveBeenCalledWith(player, id, expect.any(String));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers.etag).toBeUndefined();
  });
  it('rechaza ruta inválida, parámetros y cuerpo no declarados', async () => {
    expect((await post('no-uuid').expect(400)).body.code).toBe(
      'INVALID_REQUEST',
    );
    await request(app.getHttpServer())
      .post(`/api/v1/attempts/${id}/heartbeats?playerId=x`)
      .set('Authorization', 'Bearer test')
      .expect(400);
    await post().send({ prueba: true }).expect(400);
    expect(execute).not.toHaveBeenCalled();
  });
  it.each([
    ['AUTHENTICATION_REQUIRED', 401],
    ['ACCOUNT_RESTRICTED', 403],
    ['RESOURCE_NOT_FOUND', 404],
  ])('devuelve %s con estado %i', async (code, status) => {
    execute.mockResolvedValue({ kind: 'rejected', code });
    const response = await post().expect(status);
    expect(response.body.code).toBe(code);
    if (status === 401)
      expect(response.headers['www-authenticate']).toBe('Bearer');
  });
  it('limita antes de autenticar', async () => {
    check.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 2 });
    const response = await post().expect(429);
    expect(response.headers['retry-after']).toBe('2');
    expect(verify).not.toHaveBeenCalled();
  });
});
