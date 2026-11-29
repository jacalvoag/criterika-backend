import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CollectionHttpController } from '../src/modules/collection/collection-http.controller.js';
import { CollectionQueryService } from '../src/modules/collection/collection-query.service.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const CARD = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const card = {
  id: CARD,
  unidadId: '00000000-0000-4000-8000-000000000a01',
  nombre: 'Carta',
  descripcion: 'Descripción',
  obtenida: false,
  imagenBaseMediaId: null,
  etapaActual: 0,
  evoluciones: [1, 2, 3].map((etapa) => ({
    etapa,
    costoGemas: etapa * 100,
    obtenida: false,
    disponible: false,
    imagenMediaId: null,
  })),
};
const BASE = '/api/v1/collection/cards';

describe('Colección del jugador (HTTP, servicios simulados)', () => {
  let app: INestApplication;
  const list = vi.fn();
  const get = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    list.mockReset().mockResolvedValue({
      kind: 'page',
      page: { items: [card], nextCursor: null },
    });
    get.mockReset().mockResolvedValue({ kind: 'card', card });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue({
      ok: true,
      player: {
        accountId: ACCOUNT,
        sessionId: 's1',
        actor: { tipo: 'JUGADOR', actorId: ACCOUNT },
        identityConfirmedAt: null,
      },
    });
    const module = await Test.createTestingModule({
      controllers: [CollectionHttpController],
      providers: [
        { provide: CollectionQueryService, useValue: { list, get } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        PlayerAuthGuard,
        RegistrationRateLimitGuard,
        { provide: APP_FILTER, useClass: InvalidRequestFilter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  const read = (query = '') =>
    request(app.getHttpServer())
      .get(`${BASE}${query}`)
      .set('Authorization', 'Bearer x');
  const detail = (id = CARD) =>
    request(app.getHttpServer())
      .get(`${BASE}/${id}`)
      .set('Authorization', 'Bearer x');
  const common = (r: request.Response) => {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  };
  const problem = (r: request.Response, status: number, code: string) => {
    expect(r.status).toBe(status);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.body.code).toBe(code);
    common(r);
    if (status === 401) expect(r.headers['www-authenticate']).toBe('Bearer');
    else expect(r.headers['www-authenticate']).toBeUndefined();
  };

  describe('listado', () => {
    it('200 con la página, la cuenta del guard y sin ETag', async () => {
      const r = await read().expect(200);
      expect(r.body).toEqual({ items: [card], nextCursor: null });
      expect(r.headers['content-type']).toMatch(/application\/json/);
      expect(r.headers['etag']).toBeUndefined();
      common(r);
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: ACCOUNT }),
        {},
      );
    });
    it('pasa solo los parámetros declarados', async () => {
      await read('?limit=5&cursor=abc').expect(200);
      expect(list.mock.calls[0][1]).toEqual({ limit: '5', cursor: 'abc' });
    });
    it('If-None-Match: * nunca produce 304', async () => {
      const r = await read().set('If-None-Match', '*');
      expect(r.status).toBe(200);
    });
    it.each([
      '?limit=1&limit=2',
      '?cursor=a&cursor=b',
      '?otro=1',
      '?playerId=x',
      '?q=a',
      '?limit[a]=1',
    ])('parámetros %s: 400', async (q) => {
      problem(await read(q), 400, 'INVALID_REQUEST');
      expect(list).not.toHaveBeenCalled();
    });
    it('no admite cuerpo', async () => {
      const r = await request(app.getHttpServer())
        .get(BASE)
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .send('{"a":1}');
      problem(r, 400, 'INVALID_REQUEST');
    });
    it.each([
      ['INVALID_CURSOR', 400],
      ['VALIDATION_FAILED', 422],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('rechazo %s del servicio: %i', async (code, status) => {
      list.mockResolvedValue({ kind: 'rejected', code });
      problem(await read(), status, code);
    });
    it('error interno: 500 sanitizado', async () => {
      list.mockRejectedValue(new Error('relation terminos password=secreto'));
      const r = await read();
      expect(r.status).toBe(500);
      expect(JSON.stringify(r.body)).not.toMatch(/terminos|secreto/);
      common(r);
    });
  });

  describe('detalle', () => {
    it('200 y UUID normalizado a minúsculas', async () => {
      const r = await detail(CARD.toUpperCase()).expect(200);
      expect(r.body).toEqual(card);
      expect(get).toHaveBeenCalledWith(expect.anything(), CARD);
    });
    it('UUID inválido o con consulta: 400', async () => {
      problem(await detail('no-uuid'), 400, 'INVALID_REQUEST');
      problem(
        await request(app.getHttpServer())
          .get(`${BASE}/${CARD}?q=x`)
          .set('Authorization', 'Bearer x'),
        400,
        'INVALID_REQUEST',
      );
      expect(get).not.toHaveBeenCalled();
    });
    it('inexistente, ajeno o no desbloqueado: 404', async () => {
      get.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
      problem(await detail(), 404, 'RESOURCE_NOT_FOUND');
    });
  });

  describe.each([
    ['listado', () => read()],
    ['detalle', () => detail()],
  ])('autenticación y límite: %s', (_name, call) => {
    it('sin credencial, token administrativo, vencido o revocado: 401', async () => {
      verify.mockResolvedValue({ ok: false });
      const r = await call();
      expect(r.status).toBe(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(list).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });
    it('límite antes del guard y del servicio: 429 con Retry-After', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
      const r = await call();
      expect(r.status).toBe(429);
      expect(r.body.code).toBe('RATE_LIMITED');
      expect(r.headers['retry-after']).toBe('17');
      expect(verify).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });
  });

  it('cada ruta usa su propia operación de límite', async () => {
    await read();
    await detail();
    expect(check.mock.calls.map((c) => c[1])).toEqual([
      'collection_list',
      'collection_detail',
    ]);
  });
});
