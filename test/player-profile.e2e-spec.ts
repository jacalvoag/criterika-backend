import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerProfileHttpController } from '../src/modules/accounts/player-profile-http.controller.js';
import { PlayerProfileService } from '../src/modules/accounts/player-profile.service.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';

const profile = {
  id: '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f',
  nombre: 'Ana',
  apellidos: 'Pérez',
  fechaNacimiento: '2000-01-01',
  correo: 'ana@example.test',
  avatarMediaId: null,
  estado: 'ACTIVA',
  suspensionHasta: null,
  creadaEn: '2026-01-01T00:00:00.000Z',
  version: 4,
};

describe('Perfil propio (HTTP)', () => {
  let app: INestApplication;
  const get = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    get.mockReset().mockResolvedValue({ kind: 'profile', profile });
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue({
      ok: true,
      player: {
        accountId: 'acc',
        sessionId: 'cur',
        actor: { tipo: 'JUGADOR', actorId: 'acc' },
        identityConfirmedAt: null,
      },
    });
    const module = await Test.createTestingModule({
      controllers: [PlayerProfileHttpController],
      providers: [
        { provide: PlayerProfileService, useValue: { get } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        PlayerAuthGuard,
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
      .get(`/api/v1/me${query}`)
      .set('Authorization', 'Bearer x');

  describe('GET /me', () => {
    it('200 con el perfil, ETag fuerte de su versión, sin caché y con correlación', async () => {
      const r = await read().expect(200);
      expect(r.body).toEqual(profile);
      expect(r.headers.etag).toBe('"v4"');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(check).toHaveBeenCalledWith(expect.any(String), 'profile_get');
    });
    it('la cuenta sale de la sesión verificada', async () => {
      await read().expect(200);
      expect(get).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: 'acc', sessionId: 'cur' }),
      );
    });
    it('no implementa caché condicional: If-None-Match no produce 304', async () => {
      const r = await read().set('If-None-Match', '"v4"').expect(200);
      expect(r.body).toEqual(profile);
    });
    it.each(['?cuenta=otra', '?limit=1', '?x=1&x=2'])(
      'consulta no declarada %s: 400 sin tocar el servicio',
      async (query) => {
        const r = await read(query).expect(400);
        expect(r.body.code).toBe('INVALID_REQUEST');
        expect(get).not.toHaveBeenCalled();
      },
    );
    it('cuerpo declarado: 400', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/me')
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .send({ id: 'otra' })
        .expect(400);
      expect(get).not.toHaveBeenCalled();
    });
    it('401 decidido por el servicio tras la guarda lleva WWW-Authenticate', async () => {
      get.mockResolvedValue({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await read().expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
    });
    it('401 de la guarda: desafío, no-store y sin ejecutar nada', async () => {
      verify.mockResolvedValue({
        ok: false,
        reason: 'MISSING_CREDENTIALS',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await request(app.getHttpServer())
        .get('/api/v1/me')
        .expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(get).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    });
    it('límite de solicitudes: 429 con Retry-After y sin ejecutar la operación', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
      const r = await read().expect(429);
      expect(r.headers['retry-after']).toBe('17');
      expect(r.body.code).toBe('RATE_LIMITED');
      expect(get).not.toHaveBeenCalled();
    });
    it('una falla interna es un 500 sanitizado', async () => {
      get.mockRejectedValue(new Error('detalle interno secreto'));
      const r = await read().expect(500);
      expect(JSON.stringify(r.body)).not.toContain('secreto');
      expect(r.body.code).toBe('INTERNAL_ERROR');
    });
  });
});
