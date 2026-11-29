import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';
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
  const update = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();

  beforeEach(async () => {
    get.mockReset().mockResolvedValue({ kind: 'profile', profile });
    update.mockReset().mockResolvedValue({
      kind: 'updated',
      replayed: false,
      profile: { ...profile, nombre: 'Ana María', version: 5 },
    });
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
        { provide: PlayerProfileService, useValue: { get, update } },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: PlayerSessionVerifier, useValue: { verify } },
        PlayerAuthGuard,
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
      .get(`/api/v1/me${query}`)
      .set('Authorization', 'Bearer x');

  describe('JSON inválido', () => {
    it('400 INVALID_REQUEST sin tocar guardia, limitador ni servicio y sin reflejar el contenido', async () => {
      const r = await request(app.getHttpServer())
        .patch('/api/v1/me')
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .set('If-Match', '"v4"')
        .send('{"nombre":"FRAGMENTO-FICTICIO"');
      expect(r.status).toBe(400);
      expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.code).toBe('INVALID_REQUEST');
      expect(r.headers['x-request-id']).toBe(r.body.requestId);
      expect(r.text).not.toContain('FRAGMENTO-FICTICIO');
      expect(update).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    });

    it('un JSON válido sigue el flujo normal', async () => {
      await request(app.getHttpServer())
        .patch('/api/v1/me')
        .set('Authorization', 'Bearer x')
        .set('Content-Type', 'application/json')
        .set('If-Match', '"v4"')
        .set('Idempotency-Key', '8d3c0f2e-6a1b-4c7d-9e5f-1a2b3c4d5e6f')
        .send('{"nombre":"Ana María"}')
        .expect(200);
      expect(update).toHaveBeenCalledTimes(1);
    });
  });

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

  describe('PATCH /me', () => {
    const KEY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const patch = (
      body: unknown = { nombre: 'Ana María' },
      headers: Record<string, string | undefined> = {},
      query = '',
    ) => {
      const call = request(app.getHttpServer())
        .patch(`/api/v1/me${query}`)
        .set('Authorization', 'Bearer x');
      const all = { 'Idempotency-Key': KEY, 'If-Match': '"v4"', ...headers };
      for (const [name, value] of Object.entries(all))
        if (value !== undefined) call.set(name, value);
      return call.send(body as object);
    };

    it('200 con el perfil resultante, su ETag, no-store, correlación y Idempotency-Replayed', async () => {
      const r = await patch().expect(200);
      expect(r.body).toMatchObject({ nombre: 'Ana María', version: 5 });
      expect(r.headers.etag).toBe('"v5"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(check).toHaveBeenCalledWith(expect.any(String), 'profile_update');
    });

    it('un replay conserva el cuerpo y el ETag guardados', async () => {
      update.mockResolvedValue({
        kind: 'updated',
        replayed: true,
        profile: { ...profile, version: 5 },
      });
      const r = await patch().expect(200);
      expect(r.headers['idempotency-replayed']).toBe('true');
      expect(r.headers.etag).toBe('"v5"');
      expect(r.body.version).toBe(5);
    });

    it('pasa al servicio solo la cuenta verificada, los campos recortados, la versión y la clave', async () => {
      await patch({ nombre: '  Ana ', apellidos: "O'Brien" }).expect(200);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: 'acc', sessionId: 'cur' }),
        {
          changes: { nombre: 'Ana', apellidos: "O'Brien" },
          expectedVersion: 4n,
          key: KEY,
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        },
      );
    });

    it('Idempotency-Key ausente o inválida: 400 sin ejecutar nada', async () => {
      const missing = await patch(undefined, {
        'Idempotency-Key': undefined,
      }).expect(400);
      expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      const invalid = await patch(undefined, {
        'Idempotency-Key': 'no-uuid',
      }).expect(400);
      expect(invalid.body.code).toBe('INVALID_REQUEST');
      expect(update).not.toHaveBeenCalled();
    });

    it('If-Match ausente es 428 IF_MATCH_REQUIRED', async () => {
      const r = await patch(undefined, { 'If-Match': undefined }).expect(428);
      expect(r.body.code).toBe('IF_MATCH_REQUIRED');
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(update).not.toHaveBeenCalled();
    });

    it.each([
      '*',
      'W/"v4"',
      'v4',
      '"v0"',
      '"v04"',
      '"v4", "v5"',
      '"v4","v4"',
      '""',
      '"v-1"',
    ])('If-Match %s es 400 INVALID_REQUEST', async (value) => {
      const r = await patch(undefined, { 'If-Match': value }).expect(400);
      expect(r.body.code).toBe('INVALID_REQUEST');
      expect(update).not.toHaveBeenCalled();
    });

    it('el If-Match no pierde precisión: una versión mayor que 2^53 llega como bigint exacto', async () => {
      await patch(undefined, { 'If-Match': '"v9007199254740993"' }).expect(200);
      expect(update.mock.calls[0][1].expectedVersion).toBe(9007199254740993n);
    });

    it.each([
      [{}, 400],
      [[], 400],
      [null, 400],
      ['Ana', 400],
      [{ nombre: null }, 400],
      [{ nombre: 5 }, 400],
      [{ nombre: ['Ana'] }, 400],
      [{ nombre: { x: 1 } }, 400],
      [{ nombre: 'Ana', correo: 'a@b.c' }, 400],
      [{ nombre: 'Ana', fechaNacimiento: '2000-01-01' }, 400],
      [{ nombre: 'Ana', rol: 'ADMINISTRADOR' }, 400],
      [{ nombre: 'Ana', version: 9 }, 400],
      [{ id: 'otra' }, 400],
      [{ nombre: '' }, 422],
      [{ nombre: '   ' }, 422],
      [{ apellidos: 'a'.repeat(121) }, 422],
      [{ nombre: 'a\u0000b' }, 422],
    ])('cuerpo %j es %i y no ejecuta la operación', async (body, status) => {
      const r = await patch(body).expect(status);
      expect(r.body.code).toBe(
        status === 400 ? 'INVALID_REQUEST' : 'VALIDATION_FAILED',
      );
      expect(update).not.toHaveBeenCalled();
    });

    it('acepta 120 caracteres y Unicode válido', async () => {
      await patch({ nombre: 'a'.repeat(120), apellidos: 'Ñandú 李' }).expect(
        200,
      );
    });

    it('parámetros de consulta no declarados: 400', async () => {
      const r = await patch(undefined, {}, '?cuenta=otra').expect(400);
      expect(r.body.code).toBe('INVALID_REQUEST');
      expect(update).not.toHaveBeenCalled();
    });

    it.each([
      ['VERSION_CONFLICT', 412],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['STATE_CONFLICT', 409],
      ['AUTHENTICATION_REQUIRED', 401],
    ])('el rechazo %s se responde %i en problem+json', async (code, status) => {
      update.mockResolvedValue({ kind: 'rejected', code });
      const r = await patch().expect(status);
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.code).toBe(code);
      expect(r.headers.etag ?? '').not.toMatch(/^"v/);
    });

    it('un 401 decidido por el servicio lleva WWW-Authenticate', async () => {
      update.mockResolvedValue({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await patch().expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
    });

    it('401 de la guarda: sin ejecutar nada y con desafío', async () => {
      verify.mockResolvedValue({
        ok: false,
        reason: 'MISSING_CREDENTIALS',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await request(app.getHttpServer())
        .patch('/api/v1/me')
        .set('Idempotency-Key', KEY)
        .set('If-Match', '"v4"')
        .send({ nombre: 'Ana' })
        .expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(update).not.toHaveBeenCalled();
    });

    it('límite de solicitudes: 429 con Retry-After y sin ejecutar la operación', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      const r = await patch().expect(429);
      expect(r.headers['retry-after']).toBe('9');
      expect(update).not.toHaveBeenCalled();
    });

    it('una falla interna es un 500 sanitizado', async () => {
      update.mockRejectedValue(new Error('detalle interno secreto'));
      const r = await patch().expect(500);
      expect(JSON.stringify(r.body)).not.toContain('secreto');
      expect(r.body.code).toBe('INTERNAL_ERROR');
    });
  });
});
