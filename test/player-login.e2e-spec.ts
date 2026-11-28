import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerLoginApplication } from '../src/modules/auth/player-login-application.js';
import { PlayerRefreshApplication } from '../src/modules/auth/player-refresh-application.js';
import { PlayerLoginHttpController } from '../src/modules/auth/player-login-http.controller.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';

const KEY = '33333333-3333-4333-8333-333333333333';
const credentials = {
  correo: 'ana@example.test',
  contrasena: 'Ejemplo-seguro-2026',
};

describe('POST /api/v1/auth/sessions (HTTP)', () => {
  let app: INestApplication;
  const login = vi.fn();
  const check = vi.fn();
  const refresh = vi.fn();

  beforeEach(async () => {
    login.mockReset();
    refresh.mockReset();
    check.mockReset().mockResolvedValue({ allowed: true });
    const module = await Test.createTestingModule({
      controllers: [PlayerLoginHttpController],
      providers: [
        { provide: PlayerLoginApplication, useValue: { login } },
        { provide: PlayerRefreshApplication, useValue: { refresh } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', false);
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  const post = (key: string | undefined = KEY) => {
    const r = request(app.getHttpServer()).post('/api/v1/auth/sessions');
    return (key ? r.set('Idempotency-Key', key) : r).send(credentials);
  };

  it('responde 200 sin caché, con identificador y marca de repetición', async () => {
    login.mockResolvedValue({
      status: 200,
      body: { sessionId: 's' },
      replayed: true,
    });
    const r = await post().expect(200);
    expect(r.body).toEqual({ sessionId: 's' });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers['idempotency-replayed']).toBe('true');
    expect(login).toHaveBeenCalledWith(
      credentials,
      KEY,
      r.headers['x-request-id'],
    );
    expect(check).toHaveBeenCalledWith(expect.any(String), 'login');
  });

  it('entrega los rechazos como problem+json sin datos de la cuenta', async () => {
    login.mockResolvedValue({
      status: 401,
      body: { code: 'INVALID_CREDENTIALS' },
      replayed: false,
    });
    const r = await post().expect(401);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.body).toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
      requestId: r.headers['x-request-id'],
    });
    expect(JSON.stringify(r.body)).not.toContain('ana@example.test');
  });

  it('responde 429 con Retry-After sin llegar a la aplicación', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    const r = await post().expect(429);
    expect(r.headers['retry-after']).toBe('42');
    expect(r.body.code).toBe('RATE_LIMITED');
    expect(login).not.toHaveBeenCalled();
  });

  it('un tiempo de espera inválido o un fallo interno terminan en 500 genérico', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 0 });
    expect((await post().expect(500)).body.code).toBe('INTERNAL_ERROR');
    check.mockResolvedValue({ allowed: true });
    login.mockRejectedValue(new Error('detalle interno secreto'));
    const r = await post().expect(500);
    expect(JSON.stringify(r.body)).not.toContain('secreto');
  });

  it('pasa la clave ausente a la aplicación para que responda 400', async () => {
    login.mockResolvedValue({
      status: 400,
      body: { code: 'IDEMPOTENCY_KEY_REQUIRED' },
      replayed: false,
    });
    await post('').expect(400);
    expect(login.mock.calls[0][1]).toBeUndefined();
  });

  describe('POST /api/v1/auth/refresh', () => {
    const send = (key: string = KEY) =>
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Idempotency-Key', key)
        .send({ refreshToken: 'r'.repeat(43) });

    it('renueva con el mismo tratamiento de cabeceras y su propio límite', async () => {
      refresh.mockResolvedValue({
        status: 200,
        body: { sessionId: 's' },
        replayed: false,
      });
      const r = await send().expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(refresh).toHaveBeenCalledWith(
        { refreshToken: 'r'.repeat(43) },
        KEY,
        r.headers['x-request-id'],
      );
      expect(check).toHaveBeenCalledWith(expect.any(String), 'refresh');
      expect(login).not.toHaveBeenCalled();
    });

    it('la reutilización llega como 401 REFRESH_REUSED sin eco del token', async () => {
      refresh.mockResolvedValue({
        status: 401,
        body: { code: 'REFRESH_REUSED' },
        replayed: false,
      });
      const r = await send().expect(401);
      expect(r.body.code).toBe('REFRESH_REUSED');
      expect(JSON.stringify(r.body)).not.toContain('rrrr');
    });

    it('respeta el límite de solicitudes', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });
      const r = await send().expect(429);
      expect(r.headers['retry-after']).toBe('7');
      expect(refresh).not.toHaveBeenCalled();
    });
  });
});
