import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PlayerAuthGuard } from '../security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../security/player-session-verifier.js';
import { PlayerEconomyController } from './player-economy.controller.js';
import {
  PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  PLAYER_ECONOMY_RATE_LIMITER,
  PlayerEconomyRateLimiterService,
} from './player-economy-rate-limiter.js';
import { PlayerEconomyService } from './player-economy.service.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const player = {
  accountId,
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: { tipo: 'JUGADOR' as const, actorId: accountId },
};
const economy = {
  gemas: 150,
  xp: 100,
  vidas: {
    totales: 5,
    disponibles: 4,
    reservadas: 1,
    maximo: 5,
    proximaRegeneracionEn: null,
  },
  racha: {
    dias: 1,
    ultimaFechaLocalAprobada: '2026-11-15',
    zonaHoraria: 'America/Mexico_City',
  },
  calculadaEn: '2026-11-15T19:00:00.000Z',
};
const UUID = /^[0-9a-f-]{36}$/;

describe('PlayerEconomyController', () => {
  let app: INestApplication;
  const verifier = { verify: vi.fn() };
  const service = {
    economyOf: vi.fn(),
    progressOf: vi.fn(),
    movementsOf: vi.fn(),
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
    const module = await Test.createTestingModule({
      controllers: [PlayerEconomyController],
      providers: [
        PlayerAuthGuard,
        { provide: PlayerSessionVerifier, useValue: verifier },
        { provide: PlayerEconomyService, useValue: service },
        { provide: PLAYER_ECONOMY_RATE_LIMITER, useValue: limiter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (path: string) =>
    request(app.getHttpServer())
      .get(`/api/v1/me/${path}`)
      .set('Authorization', 'Bearer valido');

  it.each(['economy', 'progress', 'gem-movements'])(
    'GET /me/%s sin token responde 401 problem+json',
    async (path) => {
      const result = await request(app.getHttpServer())
        .get(`/api/v1/me/${path}`)
        .expect(401);
      expect(result.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(result.headers['www-authenticate']).toBe('Bearer');
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.headers['x-request-id']).toMatch(UUID);
      expect(result.body).toEqual({
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail:
          'Credenciales, código, token o sesión no válidos. No revela si existe una cuenta.',
        code: 'AUTHENTICATION_REQUIRED',
        requestId: result.headers['x-request-id'],
      });
      expect(service.economyOf).not.toHaveBeenCalled();
      expect(service.progressOf).not.toHaveBeenCalled();
      expect(service.movementsOf).not.toHaveBeenCalled();
    },
  );

  it('GET /me/economy responde la proyección del jugador autenticado', async () => {
    service.economyOf.mockResolvedValue(economy);
    const result = await get('economy').expect(200);
    expect(result.body).toEqual(economy);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['x-request-id']).toMatch(UUID);
    expect(service.economyOf).toHaveBeenCalledWith(accountId);
  });

  it('GET /me/progress responde el resumen', async () => {
    const progress = {
      unidadesCompletadas: 0,
      nivelesCompletados: 1,
      siguienteNivelId: null,
      cartasObtenidas: 0,
      evolucionesObtenidas: 0,
      terminosDesbloqueados: 0,
    };
    service.progressOf.mockResolvedValue(progress);
    expect((await get('progress').expect(200)).body).toEqual(progress);
  });

  it('GET /me/gem-movements pasa cursor y límite', async () => {
    service.movementsOf.mockResolvedValue({
      ok: true,
      page: { items: [], nextCursor: null },
    });
    const result = await get('gem-movements?cursor=abc&limit=5').expect(200);
    expect(result.body).toEqual({ items: [], nextCursor: null });
    expect(service.movementsOf).toHaveBeenCalledWith(accountId, {
      cursor: 'abc',
      limit: '5',
    });
  });

  it('cursor inválido responde 400 INVALID_CURSOR', async () => {
    service.movementsOf.mockResolvedValue({
      ok: false,
      reason: 'INVALID_CURSOR',
    });
    const result = await get('gem-movements?cursor=zz').expect(400);
    expect(result.body).toMatchObject({
      status: 400,
      code: 'INVALID_CURSOR',
      requestId: result.headers['x-request-id'],
    });
  });

  it('límite fuera de rango responde 422 VALIDATION_FAILED', async () => {
    service.movementsOf.mockResolvedValue({
      ok: false,
      reason: 'INVALID_LIMIT',
    });
    const result = await get('gem-movements?limit=101').expect(422);
    expect(result.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ path: 'limit' })],
    });
  });

  it('rechaza parámetros desconocidos o repetidos con 400 INVALID_REQUEST', async () => {
    expect((await get('economy?x=1').expect(400)).body.code).toBe(
      'INVALID_REQUEST',
    );
    expect(
      (await get('gem-movements?limit=1&limit=2').expect(400)).body.code,
    ).toBe('INVALID_REQUEST');
    expect(service.economyOf).not.toHaveBeenCalled();
    expect(service.movementsOf).not.toHaveBeenCalled();
  });

  it('un fallo interno responde 500 sin detalles', async () => {
    service.economyOf.mockRejectedValue(new Error('detalle privado SQL'));
    const result = await get('economy').expect(500);
    expect(result.body).toEqual({
      type: 'about:blank',
      title: 'InternalError',
      status: 500,
      detail:
        'Error interno inesperado. No expone excepciones, datos personales ni detalles de infraestructura.',
      code: 'INTERNAL_ERROR',
      requestId: result.headers['x-request-id'],
    });
  });

  it('un estado de jugador ausente responde 500', async () => {
    service.progressOf.mockResolvedValue(null);
    expect((await get('progress').expect(500)).body.code).toBe(
      'INTERNAL_ERROR',
    );
  });

  it.each([
    ['economy', 'economy'],
    ['progress', 'progress'],
    ['gem-movements', 'gem_movements'],
  ])(
    'GET /me/%s limitado responde 429 problem+json con Retry-After',
    async (path, route) => {
      limiter.check.mockResolvedValue({
        allowed: false,
        retryAfterSeconds: 42,
      });
      const result = await get(path).expect(429);
      expect(limiter.check).toHaveBeenCalledWith(expect.any(String), route);
      expect(result.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(result.headers['retry-after']).toBe('42');
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.headers['x-request-id']).toMatch(UUID);
      expect(result.body).toEqual({
        type: 'about:blank',
        title: 'TooManyRequests',
        status: 429,
        detail: 'Límite de frecuencia, intentos o reenvíos alcanzado.',
        code: 'RATE_LIMITED',
        requestId: result.headers['x-request-id'],
      });
      expect(service.economyOf).not.toHaveBeenCalled();
      expect(service.progressOf).not.toHaveBeenCalled();
      expect(service.movementsOf).not.toHaveBeenCalled();
    },
  );

  it('cuenta en el limitador antes de PlayerAuthGuard, también sin token', async () => {
    await request(app.getHttpServer()).get('/api/v1/me/economy').expect(401);
    expect(limiter.check).toHaveBeenCalledWith(expect.any(String), 'economy');
  });

  it('una solicitud limitada responde 429 sin consultar el verificador', async () => {
    limiter.check.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });
    const result = await request(app.getHttpServer())
      .get('/api/v1/me/economy')
      .set('Authorization', 'Bearer invalido')
      .expect(429);
    expect(result.headers['retry-after']).toBe('7');
    expect(result.body.code).toBe('RATE_LIMITED');
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('una respuesta inválida del limitador responde 500 sin detalles', async () => {
    limiter.check.mockResolvedValue({ allowed: false, retryAfterSeconds: 0 });
    const result = await get('economy').expect(500);
    expect(result.body.code).toBe('INTERNAL_ERROR');
    expect(result.headers['retry-after']).toBeUndefined();
  });
});

describe('PlayerEconomyController con el limitador real', () => {
  let app: INestApplication;
  const verifier = { verify: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    verifier.verify.mockResolvedValue({
      ok: false,
      reason: 'MALFORMED',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const module = await Test.createTestingModule({
      controllers: [PlayerEconomyController],
      providers: [
        PlayerAuthGuard,
        { provide: PlayerSessionVerifier, useValue: verifier },
        { provide: PlayerEconomyService, useValue: {} },
        {
          provide: PLAYER_ECONOMY_RATE_LIMITER,
          useClass: PlayerEconomyRateLimiterService,
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('muchas solicitudes con token inválido terminan en 429', async () => {
    const statuses: number[] = [];
    let limited: request.Response | undefined;
    for (let n = 0; n <= PLAYER_ECONOMY_LIMIT_PER_ROUTE; n++) {
      const result = await request(app.getHttpServer())
        .get('/api/v1/me/gem-movements')
        .set('Authorization', 'Bearer invalido');
      statuses.push(result.status);
      limited = result;
    }
    expect(statuses.slice(0, PLAYER_ECONOMY_LIMIT_PER_ROUTE)).toEqual(
      Array(PLAYER_ECONOMY_LIMIT_PER_ROUTE).fill(401),
    );
    expect(limited!.status).toBe(429);
    expect(limited!.headers['content-type']).toMatch(
      /application\/problem\+json/,
    );
    expect(Number(limited!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited!.headers['cache-control']).toBe('no-store');
    expect(limited!.headers['x-request-id']).toMatch(UUID);
    expect(limited!.body).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      requestId: limited!.headers['x-request-id'],
    });
    expect(verifier.verify).toHaveBeenCalledTimes(
      PLAYER_ECONOMY_LIMIT_PER_ROUTE,
    );
  });
});
