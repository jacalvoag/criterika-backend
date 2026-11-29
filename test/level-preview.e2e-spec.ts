import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { LevelPreviewHttpController } from '../src/modules/content/level-preview-http.controller.js';
import { LevelPreviewService } from '../src/modules/content/level-preview.service.js';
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

describe('vista previa del nivel HTTP', () => {
  let app: INestApplication;
  const get = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();
  beforeEach(async () => {
    get
      .mockReset()
      .mockResolvedValue({ kind: 'preview', preview: { puedeIniciar: true } });
    verify.mockReset().mockResolvedValue({ ok: true, player });
    check.mockReset().mockResolvedValue({ allowed: true });
    const module = await Test.createTestingModule({
      controllers: [LevelPreviewHttpController],
      providers: [
        { provide: LevelPreviewService, useValue: { get } },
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

  const read = (path = id) =>
    request(app.getHttpServer())
      .get(`/api/v1/levels/${path}`)
      .set('Authorization', 'Bearer test');
  it('usa la identidad autenticada, normaliza UUID y no almacena ni devuelve ETag', async () => {
    const r = await read(id.toUpperCase()).expect(200);
    expect(get).toHaveBeenCalledWith(player, id);
    expect(r.body).toEqual({ puedeIniciar: true });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers.etag).toBeUndefined();
    expect(r.headers['x-request-id']).toBeTruthy();
  });
  it('rechaza IDs y consultas no declarados', async () => {
    expect((await read('mal').expect(400)).body.code).toBe('INVALID_REQUEST');
    expect((await read(`${id}?playerId=otro`).expect(400)).body.code).toBe(
      'INVALID_REQUEST',
    );
    expect(get).not.toHaveBeenCalled();
  });
  it('distingue nivel inexistente y sesión revocada', async () => {
    get.mockResolvedValueOnce({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    expect((await read().expect(404)).body.code).toBe('RESOURCE_NOT_FOUND');
    get.mockResolvedValueOnce({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const r = await read().expect(401);
    expect(r.headers['www-authenticate']).toBe('Bearer');
  });
  it('devuelve 503 sanitizado cuando falta la configuración legal', async () => {
    get.mockResolvedValueOnce({
      kind: 'rejected',
      code: 'LEGAL_CONFIGURATION_MISSING',
    });
    const r = await read().expect(503);
    expect(r.body.code).toBe('LEGAL_CONFIGURATION_MISSING');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toBe(r.body.requestId);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
  });
  it('limita antes de autenticar y oculta fallos internos', async () => {
    check.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 2 });
    const limited = await read().expect(429);
    expect(limited.headers['retry-after']).toBe('2');
    expect(verify).not.toHaveBeenCalled();
    get.mockRejectedValueOnce(new Error('datos privados'));
    expect(JSON.stringify((await read().expect(500)).body)).not.toContain(
      'datos privados',
    );
  });
});
