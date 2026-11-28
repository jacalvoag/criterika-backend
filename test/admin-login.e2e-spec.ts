import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AdminLoginApplication } from '../src/modules/auth/admin-login-application.js';
import { AdminLoginHttpController } from '../src/modules/auth/admin-login-http.controller.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';

const KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const REFRESH = 'R'.repeat(43);

describe('Acceso administrativo (HTTP)', () => {
  let app: INestApplication;
  const createChallenge = vi.fn();
  const resend = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();
  const session = () => ({
    accessToken: 'A'.repeat(40),
    tokenType: 'Bearer',
    accessExpiresIn: 900,
    sessionExpiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
    sessionId: 'sess',
    administrador: { id: 'acc', nombre: 'Admin', rol: 'ADMINISTRADOR' },
    refreshToken: REFRESH,
  });

  beforeEach(async () => {
    createChallenge
      .mockReset()
      .mockResolvedValue({ status: 202, body: { id: ID }, replayed: false });
    resend
      .mockReset()
      .mockResolvedValue({ status: 202, body: { id: ID }, replayed: false });
    verify
      .mockReset()
      .mockImplementation(async () => ({
        status: 200,
        body: session(),
        replayed: false,
      }));
    check.mockReset().mockResolvedValue({ allowed: true });
    const module = await Test.createTestingModule({
      controllers: [AdminLoginHttpController],
      providers: [
        {
          provide: AdminLoginApplication,
          useValue: { createChallenge, resend, verify },
        },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  it('POST challenges: 202 sin caché y con límite propio', async () => {
    const r = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/challenges')
      .set('Idempotency-Key', KEY)
      .send({ correo: 'a@example.invalid', contrasena: 'Ejemplo-seguro-2026' })
      .expect(202);
    expect(r.body).toEqual({ id: ID });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(check).toHaveBeenCalledWith(expect.any(String), 'admin_challenge');
  });

  it('POST resend: 202', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/admin/auth/challenges/${ID}/resend`)
      .set('Idempotency-Key', KEY)
      .expect(202);
    expect(resend).toHaveBeenCalledWith(ID, KEY, expect.any(String));
    expect(check).toHaveBeenCalledWith(expect.any(String), 'admin_resend');
  });

  it('POST verify: el refresh va en cookie HttpOnly y nunca en el JSON', async () => {
    const r = await request(app.getHttpServer())
      .post(`/api/v1/admin/auth/challenges/${ID}/verify`)
      .set('Idempotency-Key', KEY)
      .send({ codigo: '123456' })
      .expect(200);
    expect(JSON.stringify(r.body)).not.toContain(REFRESH);
    expect(r.body).not.toHaveProperty('refreshToken');
    expect(r.body).toMatchObject({
      tokenType: 'Bearer',
      accessExpiresIn: 900,
      administrador: { rol: 'ADMINISTRADOR' },
    });
    const cookie = (r.headers['set-cookie'] as unknown as string[])[0];
    expect(cookie).toContain(`criterika_admin_refresh=${REFRESH}`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/v1\/admin\/auth(;|$)/);
    expect(Number(/Max-Age=(\d+)/.exec(cookie)![1])).toBeGreaterThan(
      8 * 3600 - 60,
    );
    expect(check).toHaveBeenCalledWith(expect.any(String), 'admin_verify');
  });

  it('código inválido: 401 problem+json sin cookie', async () => {
    verify.mockResolvedValue({
      status: 401,
      body: { code: 'CODE_INVALID' },
      replayed: false,
    });
    const r = await request(app.getHttpServer())
      .post(`/api/v1/admin/auth/challenges/${ID}/verify`)
      .set('Idempotency-Key', KEY)
      .send({ codigo: '000000' })
      .expect(401);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.body.code).toBe('CODE_INVALID');
    expect(r.headers['set-cookie']).toBeUndefined();
  });

  it('límite por IP: 429 con Retry-After', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 20 });
    const r = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/challenges')
      .set('Idempotency-Key', KEY)
      .send({})
      .expect(429);
    expect(r.headers['retry-after']).toBe('20');
    expect(createChallenge).not.toHaveBeenCalled();
  });

  it('un fallo interno no filtra detalles', async () => {
    createChallenge.mockRejectedValue(new Error('detalle secreto'));
    const r = await request(app.getHttpServer())
      .post('/api/v1/admin/auth/challenges')
      .set('Idempotency-Key', KEY)
      .send({})
      .expect(500);
    expect(JSON.stringify(r.body)).not.toContain('secreto');
  });
});
