import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PasswordRecoveryApplication } from '../src/modules/auth/password-recovery-application.js';
import { PasswordRecoveryHttpController } from '../src/modules/auth/password-recovery-http.controller.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';

const KEY = '99999999-9999-4999-8999-999999999999';

describe('Recuperación de contraseña (HTTP)', () => {
  let app: INestApplication;
  const requestFn = vi.fn();
  const resetFn = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    requestFn.mockReset().mockResolvedValue({
      status: 202,
      body: {
        mensaje:
          'Si corresponde, recibirás instrucciones en el correo indicado.',
      },
      replayed: false,
    });
    resetFn
      .mockReset()
      .mockResolvedValue({ status: 204, body: null, replayed: false });
    check.mockReset().mockResolvedValue({ allowed: true });
    const module = await Test.createTestingModule({
      controllers: [PasswordRecoveryHttpController],
      providers: [
        {
          provide: PasswordRecoveryApplication,
          useValue: { request: requestFn, reset: resetFn },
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

  it('POST /auth/password-reset-requests: 202 con acuse genérico y sin caché', async () => {
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/password-reset-requests')
      .set('Idempotency-Key', KEY)
      .send({ correo: 'a@example.invalid' })
      .expect(202);
    expect(r.body.mensaje).toContain('Si corresponde');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(check).toHaveBeenCalledWith(expect.any(String), 'recovery_request');
  });

  it('POST /auth/password-resets: 204 sin cuerpo', async () => {
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/password-resets')
      .set('Idempotency-Key', KEY)
      .send({
        correo: 'a@example.invalid',
        codigo: '004217',
        nuevaContrasena: 'Nueva-segura-2026',
      })
      .expect(204);
    expect(r.text).toBe('');
    expect(r.headers['idempotency-replayed']).toBe('false');
    expect(check).toHaveBeenCalledWith(expect.any(String), 'recovery');
  });

  it('una repetición idempotente se marca como reproducida', async () => {
    resetFn.mockResolvedValue({ status: 204, body: null, replayed: true });
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/password-resets')
      .set('Idempotency-Key', KEY)
      .send({
        correo: 'a@example.invalid',
        codigo: '004217',
        nuevaContrasena: 'Nueva-segura-2026',
      })
      .expect(204);
    expect(r.headers['idempotency-replayed']).toBe('true');
  });

  it('código inválido: 401 CODE_INVALID como problem+json sin detalles', async () => {
    resetFn.mockResolvedValue({
      status: 401,
      body: { code: 'CODE_INVALID' },
      replayed: false,
    });
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/password-resets')
      .set('Idempotency-Key', KEY)
      .send({
        correo: 'a@example.invalid',
        codigo: '004217',
        nuevaContrasena: 'Nueva-segura-2026',
      })
      .expect(401);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.body.code).toBe('CODE_INVALID');
    expect(JSON.stringify(r.body)).not.toContain('segura-2026');
    expect(JSON.stringify(r.body)).not.toContain('004217');
  });

  it('límite por IP: 429 con Retry-After sin llamar a la aplicación', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/password-reset-requests')
      .set('Idempotency-Key', KEY)
      .send({ correo: 'a@example.invalid' })
      .expect(429);
    expect(r.headers['retry-after']).toBe('42');
    expect(requestFn).not.toHaveBeenCalled();
  });

  it('un fallo interno responde 500 genérico', async () => {
    requestFn.mockRejectedValue(new Error('detalle secreto'));
    const r = await request(app.getHttpServer())
      .post('/api/v1/auth/password-reset-requests')
      .set('Idempotency-Key', KEY)
      .send({ correo: 'a@example.invalid' })
      .expect(500);
    expect(r.body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(r.body)).not.toContain('secreto');
  });
});
