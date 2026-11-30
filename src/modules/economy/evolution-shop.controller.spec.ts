import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PlayerAuthGuard } from '../security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../security/player-session-verifier.js';
import { EvolutionShopController } from './evolution-shop.controller.js';
import { EvolutionShopService } from './evolution-shop.service.js';
import { PlayerEconomyRateLimitGuard } from './player-economy-rate-limit.guard.js';
import { PLAYER_ECONOMY_RATE_LIMITER } from './player-economy-rate-limiter.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const purchaseId = '33333333-3333-4333-8333-333333333333';
const key = '44444444-4444-4444-8444-444444444444';
const cardId = '55555555-5555-4555-8555-555555555555';
const player = {
  accountId,
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: { tipo: 'JUGADOR' as const, actorId: accountId },
  identityConfirmedAt: null,
};
const receipt = {
  id: purchaseId,
  cartaId: cardId,
  etapa: 1,
  gemasGastadas: 150,
  creadaEn: '2026-11-15T19:10:00.000Z',
  carta: { id: cardId },
  economia: { gemas: 300 },
};
const UUID = /^[0-9a-f-]{36}$/;

describe('EvolutionShopController', () => {
  let app: INestApplication;
  const verifier = { verify: vi.fn() };
  const service = { purchase: vi.fn(), receipt: vi.fn() };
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
    service.receipt.mockResolvedValue({ kind: 'receipt', receipt });
    const module = await Test.createTestingModule({
      controllers: [EvolutionShopController],
      providers: [
        PlayerAuthGuard,
        PlayerEconomyRateLimitGuard,
        { provide: PlayerSessionVerifier, useValue: verifier },
        { provide: EvolutionShopService, useValue: service },
        { provide: PLAYER_ECONOMY_RATE_LIMITER, useValue: limiter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const buy = (
    body: unknown = { etapa: 1 },
    idemKey: string | null = key,
    card = cardId,
  ) => {
    const call = request(app.getHttpServer())
      .post(`/api/v1/collection/cards/${card}/evolutions`)
      .set('Authorization', 'Bearer valido');
    return (idemKey ? call.set('Idempotency-Key', idemKey) : call).send(
      body as object,
    );
  };
  const read = (id = purchaseId, auth = 'Bearer valido') =>
    request(app.getHttpServer())
      .get(`/api/v1/me/evolution-purchases/${id}`)
      .set('Authorization', auth);

  it('POST compra la etapa y responde 201 con el recibo, no-store y replay falso', async () => {
    const r = await buy().expect(201);

    expect(r.body).toEqual(receipt);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(UUID);
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(service.purchase).toHaveBeenCalledWith(player, {
      cardId,
      stage: 1,
      key,
      requestId: r.headers['x-request-id'],
    });
    expect(limiter.check).toHaveBeenCalledWith(
      expect.any(String),
      'evolution_purchases',
    );
  });

  it('POST de un replay responde 201 con Idempotency-Replayed: true', async () => {
    service.purchase.mockResolvedValue({
      kind: 'purchased',
      receipt,
      replayed: true,
    });

    const r = await buy().expect(201);

    expect(r.headers['idempotency-replayed']).toBe('true');
  });

  it('POST sin Idempotency-Key responde 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const r = await buy({ etapa: 1 }, null).expect(400);

    expect(r.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it.each([
    ['cuerpo no objeto', []],
    ['campo extra', { etapa: 1, cartaId: cardId }],
    ['sin etapa', {}],
    ['etapa texto', { etapa: '1' }],
    ['etapa decimal', { etapa: 1.5 }],
  ])('POST con %s responde 400 INVALID_REQUEST', async (_name, body) => {
    const r = await buy(body).expect(400);

    expect(r.body.code).toBe('INVALID_REQUEST');
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it.each([0, 4, -1])(
    'POST con etapa %s fuera de 1..3 responde 422 VALIDATION_FAILED',
    async (etapa) => {
      const r = await buy({ etapa }).expect(422);

      expect(r.body.code).toBe('VALIDATION_FAILED');
      expect(service.purchase).not.toHaveBeenCalled();
    },
  );

  it('POST con cardId que no es UUID responde 400 INVALID_REQUEST', async () => {
    const r = await buy({ etapa: 1 }, key, 'no-es-uuid').expect(400);

    expect(r.body.code).toBe('INVALID_REQUEST');
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it('POST con query no declarada responde 400 INVALID_REQUEST', async () => {
    const r = await request(app.getHttpServer())
      .post(`/api/v1/collection/cards/${cardId}/evolutions?x=1`)
      .set('Authorization', 'Bearer valido')
      .set('Idempotency-Key', key)
      .send({ etapa: 1 })
      .expect(400);

    expect(r.body.code).toBe('INVALID_REQUEST');
  });

  it.each([
    ['EVOLUTION_ORDER_REQUIRED', 409],
    ['EVOLUTION_ALREADY_OWNED', 409],
    ['INSUFFICIENT_GEMS', 409],
    ['IDEMPOTENCY_KEY_REUSED', 409],
    ['STATE_CONFLICT', 409],
    ['ACCOUNT_RESTRICTED', 403],
    ['ACCEPTANCE_REQUIRED', 403],
    ['RESOURCE_NOT_FOUND', 404],
    ['LEGAL_CONFIGURATION_MISSING', 503],
  ] as const)('POST rechazado %s responde %s', async (code, status) => {
    service.purchase.mockResolvedValue({ kind: 'rejected', code });

    const r = await buy().expect(status);

    expect(r.body).toMatchObject({ code, status });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(UUID);
  });

  it('POST REQUEST_IN_PROGRESS responde 409 con Retry-After', async () => {
    service.purchase.mockResolvedValue({
      kind: 'rejected',
      code: 'REQUEST_IN_PROGRESS',
    });

    const r = await buy().expect(409);

    expect(r.headers['retry-after']).toBe('1');
  });

  it('POST con sesión vencida en el servicio responde 401 con WWW-Authenticate', async () => {
    service.purchase.mockResolvedValue({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });

    const r = await buy().expect(401);

    expect(r.headers['www-authenticate']).toBe('Bearer');
  });

  it('POST limitado responde 429 antes de autenticar', async () => {
    limiter.check.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });

    const r = await request(app.getHttpServer())
      .post(`/api/v1/collection/cards/${cardId}/evolutions`)
      .set('Idempotency-Key', key)
      .send({ etapa: 1 })
      .expect(429);

    expect(r.body.code).toBe('RATE_LIMITED');
    expect(r.headers['retry-after']).toBe('7');
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('GET devuelve el recibo propio con no-store y sin ETag', async () => {
    const r = await read().set('If-None-Match', '*').expect(200);

    expect(r.body).toEqual(receipt);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['etag']).toBeUndefined();
    expect(service.receipt).toHaveBeenCalledWith(player, purchaseId);
    expect(limiter.check).toHaveBeenCalledWith(
      expect.any(String),
      'evolution_purchase_receipt',
    );
  });

  it('GET de un recibo ajeno responde 404 RESOURCE_NOT_FOUND', async () => {
    service.receipt.mockResolvedValue({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });

    const r = await read().expect(404);

    expect(r.body.code).toBe('RESOURCE_NOT_FOUND');
  });

  it('GET con ID inválido o query no declarada responde 400', async () => {
    await read('no-es-uuid').expect(400);
    await read(`${purchaseId}?x=1`).expect(400);
    expect(service.receipt).not.toHaveBeenCalled();
  });

  it('GET sin token responde 401 con WWW-Authenticate', async () => {
    const r = await read(purchaseId, 'Bearer otro').expect(401);

    expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(service.receipt).not.toHaveBeenCalled();
  });
});
