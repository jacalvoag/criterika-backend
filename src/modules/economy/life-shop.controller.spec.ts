import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PlayerAuthGuard } from '../security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../security/player-session-verifier.js';
import { LifeShopController } from './life-shop.controller.js';
import { LifeShopService } from './life-shop.service.js';
import { PlayerEconomyRateLimitGuard } from './player-economy-rate-limit.guard.js';
import { PLAYER_ECONOMY_RATE_LIMITER } from './player-economy-rate-limiter.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const purchaseId = '33333333-3333-4333-8333-333333333333';
const key = '44444444-4444-4444-8444-444444444444';
const player = {
  accountId,
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: { tipo: 'JUGADOR' as const, actorId: accountId },
  identityConfirmedAt: null,
};
const receipt = {
  id: purchaseId,
  paqueteId: 'VIDAS_3',
  vidasAgregadas: 3,
  gemasGastadas: 150,
  creadaEn: '2026-11-15T19:10:00.000Z',
  economia: { gemas: 0 },
};
const UUID = /^[0-9a-f-]{36}$/;

describe('LifeShopController', () => {
  let app: INestApplication;
  const verifier = { verify: vi.fn() };
  const service = {
    packages: vi.fn(),
    purchase: vi.fn(),
    receipt: vi.fn(),
  };
  const limiter = { check: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    limiter.check.mockResolvedValue({ allowed: true });
    verifier.verify.mockImplementation((header: unknown) =>
      Promise.resolve(
        header === 'Bearer valido'
          ? { ok: true, player }
          : { ok: false, reason: 'MALFORMED', code: 'AUTHENTICATION_REQUIRED' },
      ),
    );
    service.purchase.mockResolvedValue({
      kind: 'purchased',
      receipt,
      replayed: false,
    });
    const module = await Test.createTestingModule({
      controllers: [LifeShopController],
      providers: [
        PlayerAuthGuard,
        PlayerEconomyRateLimitGuard,
        { provide: PlayerSessionVerifier, useValue: verifier },
        { provide: LifeShopService, useValue: service },
        { provide: PLAYER_ECONOMY_RATE_LIMITER, useValue: limiter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const buy = (body: unknown = { paqueteId: 'VIDAS_3' }, idemKey = key) => {
    const call = request(app.getHttpServer())
      .post('/api/v1/me/life-purchases')
      .set('Authorization', 'Bearer valido');
    return (idemKey ? call.set('Idempotency-Key', idemKey) : call).send(
      body as object,
    );
  };

  it('GET /shop/life-packages responde la vista con no-store y X-Request-Id', async () => {
    const view = { paquetes: [], economia: { gemas: 1 } };
    service.packages.mockResolvedValue({ kind: 'packages', view });

    const result = await request(app.getHttpServer())
      .get('/api/v1/shop/life-packages')
      .set('Authorization', 'Bearer valido')
      .expect(200);

    expect(result.body).toEqual(view);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['x-request-id']).toMatch(UUID);
    expect(service.packages).toHaveBeenCalledWith(player);
  });

  it('GET /shop/life-packages con If-None-Match: * responde 200 con la vista completa y sin ETag', async () => {
    const view = { paquetes: [], economia: { gemas: 1 } };
    service.packages.mockResolvedValue({ kind: 'packages', view });

    const result = await request(app.getHttpServer())
      .get('/api/v1/shop/life-packages')
      .set('Authorization', 'Bearer valido')
      .set('If-None-Match', '*')
      .expect(200);

    expect(result.headers['content-type']).toMatch(/^application\/json/);
    expect(result.body).toEqual(view);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['x-request-id']).toMatch(UUID);
    expect(result.headers.etag).toBeUndefined();
  });

  it('GET /shop/life-packages rechaza parámetros no declarados', async () => {
    const result = await request(app.getHttpServer())
      .get('/api/v1/shop/life-packages?x=1')
      .set('Authorization', 'Bearer valido')
      .expect(400);

    expect(result.body.code).toBe('INVALID_REQUEST');
    expect(service.packages).not.toHaveBeenCalled();
  });

  it('POST /me/life-purchases responde 201 con el recibo y Idempotency-Replayed', async () => {
    const result = await buy().expect(201);

    expect(result.body).toEqual(receipt);
    expect(result.headers['idempotency-replayed']).toBe('false');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(service.purchase).toHaveBeenCalledWith(player, {
      packageId: 'VIDAS_3',
      key,
      requestId: result.headers['x-request-id'],
    });
  });

  it('un replay responde el mismo 201 marcado como repetido', async () => {
    service.purchase.mockResolvedValue({
      kind: 'purchased',
      receipt,
      replayed: true,
    });

    const result = await buy().expect(201);

    expect(result.body).toEqual(receipt);
    expect(result.headers['idempotency-replayed']).toBe('true');
  });

  it('sin Idempotency-Key responde 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const result = await buy(undefined, '').expect(400);

    expect(result.body).toMatchObject({
      status: 400,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      requestId: result.headers['x-request-id'],
    });
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it('una Idempotency-Key que no es UUID responde 400 INVALID_REQUEST', async () => {
    expect((await buy(undefined, 'abc').expect(400)).body.code).toBe(
      'INVALID_REQUEST',
    );
  });

  it.each([
    [{}, 400, 'INVALID_REQUEST'],
    [{ paqueteId: 'VIDAS_3', extra: 1 }, 400, 'INVALID_REQUEST'],
    [{ paqueteId: 3 }, 400, 'INVALID_REQUEST'],
    [['VIDAS_3'], 400, 'INVALID_REQUEST'],
    [{ paqueteId: 'VIDAS_2' }, 422, 'VALIDATION_FAILED'],
  ])('el cuerpo %j responde %s %s', async (body, status, code) => {
    const result = await buy(body).expect(status);

    expect(result.body.code).toBe(code);
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it.each([
    ['AUTHENTICATION_REQUIRED', 401],
    ['ACCOUNT_RESTRICTED', 403],
    ['ACCEPTANCE_REQUIRED', 403],
    ['INSUFFICIENT_GEMS', 409],
    ['LIFE_CAP_EXCEEDED', 409],
    ['IDEMPOTENCY_KEY_REUSED', 409],
    ['REQUEST_IN_PROGRESS', 409],
    ['STATE_CONFLICT', 409],
    ['LEGAL_CONFIGURATION_MISSING', 503],
  ])('el rechazo %s responde %s problem+json', async (code, status) => {
    service.purchase.mockResolvedValue({ kind: 'rejected', code });

    const result = await buy().expect(status);

    expect(result.headers['content-type']).toMatch(
      /application\/problem\+json/,
    );
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toMatchObject({
      type: 'about:blank',
      status,
      code,
      requestId: result.headers['x-request-id'],
    });
    expect(result.headers['www-authenticate']).toBe(
      status === 401 ? 'Bearer' : undefined,
    );
    expect(result.headers['retry-after']).toBe(
      code === 'REQUEST_IN_PROGRESS' ? '1' : undefined,
    );
  });

  it('GET /me/life-purchases/{id} responde el recibo del titular', async () => {
    service.receipt.mockResolvedValue({ kind: 'receipt', receipt });

    const result = await request(app.getHttpServer())
      .get(`/api/v1/me/life-purchases/${purchaseId.toUpperCase()}`)
      .set('Authorization', 'Bearer valido')
      .expect(200);

    expect(result.body).toEqual(receipt);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(service.receipt).toHaveBeenCalledWith(player, purchaseId);
  });

  it('GET /me/life-purchases/{id} con If-None-Match: * responde 200 con el recibo y sin ETag', async () => {
    service.receipt.mockResolvedValue({ kind: 'receipt', receipt });

    const result = await request(app.getHttpServer())
      .get(`/api/v1/me/life-purchases/${purchaseId}`)
      .set('Authorization', 'Bearer valido')
      .set('If-None-Match', '*')
      .expect(200);

    expect(result.headers['content-type']).toMatch(/^application\/json/);
    expect(result.body).toEqual(receipt);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['x-request-id']).toMatch(UUID);
    expect(result.headers.etag).toBeUndefined();
  });

  it('un recibo ajeno o inexistente responde 404 RESOURCE_NOT_FOUND', async () => {
    service.receipt.mockResolvedValue({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });

    const result = await request(app.getHttpServer())
      .get(`/api/v1/me/life-purchases/${purchaseId}`)
      .set('Authorization', 'Bearer valido')
      .expect(404);

    expect(result.body).toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });

  it('un id de recibo que no es UUID responde 400 sin consultar', async () => {
    const result = await request(app.getHttpServer())
      .get('/api/v1/me/life-purchases/no-es-uuid')
      .set('Authorization', 'Bearer valido')
      .expect(400);

    expect(result.body.code).toBe('INVALID_REQUEST');
    expect(service.receipt).not.toHaveBeenCalled();
  });

  it.each([
    ['get', '/api/v1/shop/life-packages', 'life_packages'],
    ['post', '/api/v1/me/life-purchases', 'life_purchases'],
    ['get', `/api/v1/me/life-purchases/${purchaseId}`, 'life_purchase_receipt'],
  ] as const)(
    '%s %s limitado responde 429 antes de verificar el token',
    async (method, path, route) => {
      limiter.check.mockResolvedValue({
        allowed: false,
        retryAfterSeconds: 42,
      });

      const result = await request(app.getHttpServer())
        [method](path)
        .set('Authorization', 'Bearer invalido')
        .expect(429);

      expect(limiter.check).toHaveBeenCalledWith(expect.any(String), route);
      expect(verifier.verify).not.toHaveBeenCalled();
      expect(result.headers['retry-after']).toBe('42');
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.body).toMatchObject({
        status: 429,
        code: 'RATE_LIMITED',
        requestId: result.headers['x-request-id'],
      });
    },
  );

  it('sin token responde 401 con WWW-Authenticate', async () => {
    const result = await request(app.getHttpServer())
      .post('/api/v1/me/life-purchases')
      .send({ paqueteId: 'VIDAS_3' })
      .expect(401);

    expect(result.headers['www-authenticate']).toBe('Bearer');
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it('un fallo interno responde 500 sin detalles', async () => {
    service.purchase.mockRejectedValue(new Error('detalle privado SQL'));

    const result = await buy().expect(500);

    expect(result.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(result.body)).not.toContain('SQL');
  });
});
