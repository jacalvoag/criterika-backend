import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { PlayerAcceptancesHttpController } from '../src/modules/legal/player-acceptances-http.controller.js';
import { PlayerAcceptancesService } from '../src/modules/legal/player-acceptances.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ACCOUNT = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const KEY = '4f2c705e-916d-4dae-9072-be5f60718293';
const acceptance = {
  id: '5a3d816f-a27e-4ebf-8183-cf6071829304',
  usuarioId: ACCOUNT,
  aceptadaEn: '2026-11-28T12:00:00.000Z',
  ip: '127.0.0.1',
  terminosVersionId: '2d0a5e3c-7f4b-4b8c-9e50-9c3d4e5f6071',
  avisoVersionId: '3e1b6f4d-805c-4c9d-8f61-ad4e5f607182',
  aceptaTerminos: true,
  reconoceAvisoPresentado: true,
  consienteFinalidadesIds: ['cuenta'],
};
const validBody = {
  terminosVersionId: acceptance.terminosVersionId,
  avisoVersionId: acceptance.avisoVersionId,
  aceptaTerminos: true,
  reconoceAvisoPresentado: true,
  consienteFinalidadesIds: ['cuenta'],
};

describe('Aceptaciones propias (HTTP)', () => {
  let app: INestApplication;
  const list = vi.fn();
  const create = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    list.mockReset().mockResolvedValue({
      kind: 'page',
      page: { items: [acceptance], nextCursor: null },
    });
    create
      .mockReset()
      .mockResolvedValue({ kind: 'created', acceptance, replayed: false });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue({
      ok: true,
      player: {
        accountId: ACCOUNT,
        sessionId: 'cur',
        actor: { tipo: 'JUGADOR', actorId: ACCOUNT },
        identityConfirmedAt: null,
      },
    });
    const module = await Test.createTestingModule({
      controllers: [PlayerAcceptancesHttpController],
      providers: [
        { provide: PlayerAcceptancesService, useValue: { list, create } },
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
      .get(`/api/v1/me/acceptances${query}`)
      .set('Authorization', 'Bearer x');
  const write = (
    body: unknown = validBody,
    headers: Record<string, string> = {},
  ) => {
    const call = request(app.getHttpServer())
      .post('/api/v1/me/acceptances')
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY);
    for (const [name, value] of Object.entries(headers)) call.set(name, value);
    return call.send(body as object);
  };
  const common = (r: request.Response) => {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  };
  const problem = (r: request.Response, status: number, code: string) => {
    expect(r.status).toBe(status);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.body.code).toBe(code);
    expect(r.body.requestId).toBe(r.headers['x-request-id']);
    common(r);
  };

  describe('GET', () => {
    it('200 con la página, la cuenta del guard y encabezados', async () => {
      const r = await read().expect(200);
      expect(r.body).toEqual({ items: [acceptance], nextCursor: null });
      common(r);
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: ACCOUNT }),
        { cursor: undefined, limit: undefined },
      );
    });
    it('pasa cursor y límite sin interpretarlos', async () => {
      await read('?cursor=abc&limit=5').expect(200);
      expect(list.mock.calls[0][1]).toEqual({ cursor: 'abc', limit: '5' });
    });
    it('no admite una cuenta enviada por el cliente', async () => {
      problem(await read(`?usuarioId=${ACCOUNT}`), 400, 'INVALID_REQUEST');
      expect(list).not.toHaveBeenCalled();
    });
    it.each([
      '?limit=1&limit=2',
      '?cursor=a&cursor=b',
      '?otro=1',
      '?limit[]=1',
    ])('parámetros repetidos o desconocidos %s: 400', async (query) => {
      problem(await read(query), 400, 'INVALID_REQUEST');
      expect(list).not.toHaveBeenCalled();
    });
    it('no admite cuerpo', async () => {
      const r = await request(app.getHttpServer())
        .get('/api/v1/me/acceptances')
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .send('{"a":1}');
      problem(r, 400, 'INVALID_REQUEST');
    });
    it.each([
      ['INVALID_CURSOR', 400],
      ['VALIDATION_FAILED', 422],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('traduce el rechazo %s a %i', async (code, status) => {
      list.mockResolvedValue({ kind: 'rejected', code });
      const r = await read('?limit=1');
      problem(r, status, code);
      if (status === 401) expect(r.headers['www-authenticate']).toBe('Bearer');
    });
    it('sin token: 401 con desafío Bearer y correlación', async () => {
      verify.mockResolvedValue({
        ok: false,
        reason: 'AUTHENTICATION_REQUIRED',
      });
      const r = await request(app.getHttpServer()).get(
        '/api/v1/me/acceptances',
      );
      problem(r, 401, 'AUTHENTICATION_REQUIRED');
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(list).not.toHaveBeenCalled();
    });
  });

  describe('POST', () => {
    it('201 con la evidencia, Idempotency-Replayed y los datos del cuerpo sin cuenta ni IP', async () => {
      const r = await write().expect(201);
      expect(r.body).toEqual(acceptance);
      expect(r.headers['idempotency-replayed']).toBe('false');
      common(r);
      const args = create.mock.calls[0][1];
      expect(args.body).toEqual(validBody);
      expect(args.key).toBe(KEY);
    });
    it('un replay se anuncia en el encabezado', async () => {
      create.mockResolvedValue({ kind: 'created', acceptance, replayed: true });
      const r = await write().expect(201);
      expect(r.headers['idempotency-replayed']).toBe('true');
    });
    it('la IP sale de la conexión, no de encabezados ni del cuerpo', async () => {
      await write(
        { ...validBody },
        {
          'X-Forwarded-For': '203.0.113.9',
          Forwarded: 'for=203.0.113.10',
          'X-Real-IP': '203.0.113.11',
        },
      ).expect(201);
      const args = create.mock.calls[0][1];
      expect(args.ip).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
      expect(JSON.stringify(args)).not.toContain('203.0.113');
    });
    it('exige la clave de idempotencia', async () => {
      const r = await request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Authorization', 'Bearer x')
        .send(validBody);
      problem(r, 400, 'IDEMPOTENCY_KEY_REQUIRED');
      expect(create).not.toHaveBeenCalled();
    });
    it('una clave que no es UUID es 400', async () => {
      problem(
        await write(validBody, { 'Idempotency-Key': 'abc' }),
        400,
        'INVALID_REQUEST',
      );
    });
    it.each([[[]], ['texto'], [null]])(
      'cuerpo que no es un objeto (%j): 400',
      async (body) => {
        const r = await request(app.getHttpServer())
          .post('/api/v1/me/acceptances')
          .set('Authorization', 'Bearer x')
          .set('Idempotency-Key', KEY)
          .set('Content-Type', 'application/json')
          .send(JSON.stringify(body));
        problem(r, 400, 'INVALID_REQUEST');
        expect(create).not.toHaveBeenCalled();
      },
    );
    it('no exige If-Match ni reautenticación reciente', async () => {
      await write().expect(201);
    });
    it.each([
      ['VALIDATION_FAILED', 422],
      ['LEGAL_VERSION_OUTDATED', 409],
      ['LEGAL_CONFIGURATION_MISSING', 503],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['STATE_CONFLICT', 409],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('traduce el rechazo %s a %i', async (code, status) => {
      create.mockResolvedValue({ kind: 'rejected', code });
      problem(await write(), status, code);
    });
    it('un fallo inesperado es 500 genérico sin detalles', async () => {
      create.mockRejectedValue(new Error('detalle-interno-secreto'));
      const r = await write();
      problem(r, 500, 'INTERNAL_ERROR');
      expect(r.text).not.toContain('detalle-interno-secreto');
    });
    it('JSON inválido: 400 INVALID_REQUEST sin llegar al servicio, límite ni guardia', async () => {
      const r = await request(app.getHttpServer())
        .post('/api/v1/me/acceptances')
        .set('Authorization', 'Bearer x')
        .set('Idempotency-Key', KEY)
        .set('Content-Type', 'application/json')
        .send('{"aceptaTerminos":tr');
      problem(r, 400, 'INVALID_REQUEST');
      expect(create).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    });
  });

  describe('límite por dirección', () => {
    it.each([
      ['GET', 'acceptance_list'],
      ['POST', 'acceptance_create'],
    ])('%s cuenta la operación %s antes de autenticar', async (method, op) => {
      await (method === 'GET' ? read() : write()).expect(
        method === 'GET' ? 200 : 201,
      );
      expect(check).toHaveBeenCalledWith(expect.any(String), op);
    });
    it.each(['GET', 'POST'])(
      '%s: al superar el límite responde 429 con Retry-After sin consultar la sesión ni escribir',
      async (method) => {
        check.mockResolvedValue({ allowed: false, retryAfterSeconds: 37 });
        const r = await (method === 'GET' ? read() : write());
        problem(r, 429, 'RATE_LIMITED');
        expect(r.headers['retry-after']).toBe('37');
        expect(verify).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      },
    );
    it('también se limita a quien no envía token', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 5 });
      const r = await request(app.getHttpServer()).get(
        '/api/v1/me/acceptances',
      );
      problem(r, 429, 'RATE_LIMITED');
      expect(verify).not.toHaveBeenCalled();
    });
  });
});
