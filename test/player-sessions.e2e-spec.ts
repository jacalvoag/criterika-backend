import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlayerSessionManagement } from '../src/modules/auth/player-session-management.js';
import { PlayerSessionsHttpController } from '../src/modules/auth/player-sessions-http.controller.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { PlayerAuthGuard } from '../src/modules/security/player-auth.guard.js';
import { PlayerSessionVerifier } from '../src/modules/security/player-session-verifier.js';

const KEY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SID = '2d0a5e3c-7f41-4b8c-9e5a-9c3d4e5f6071';

describe('Gestión de sesiones propias (HTTP)', () => {
  let app: INestApplication;
  const list = vi.fn();
  const revoke = vi.fn();
  const verify = vi.fn();
  const check = vi.fn();
  const page = {
    items: [
      {
        id: SID,
        rol: 'JUGADOR',
        creadaEn: '2026-11-28T10:00:00.000Z',
        expiraEn: '2026-12-28T10:00:00.000Z',
        esActual: true,
      },
    ],
    nextCursor: null,
  };

  beforeEach(async () => {
    list.mockReset().mockResolvedValue({ kind: 'page', page });
    revoke.mockReset().mockResolvedValue({ kind: 'revoked', replayed: false });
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
      controllers: [PlayerSessionsHttpController],
      providers: [
        { provide: PlayerSessionManagement, useValue: { list, revoke } },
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

  const get = (query = '') =>
    request(app.getHttpServer())
      .get(`/api/v1/me/sessions${query}`)
      .set('Authorization', 'Bearer x');
  const del = (id = SID) =>
    request(app.getHttpServer())
      .delete(`/api/v1/me/sessions/${id}`)
      .set('Authorization', 'Bearer x')
      .set('Idempotency-Key', KEY);

  describe('GET /me/sessions', () => {
    it('200 con la página, sin caché y con identificador de solicitud', async () => {
      const r = await get().expect(200);
      expect(r.body).toEqual(page);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(r.body)).not.toMatch(/token|hash|ip/i);
      expect(check).toHaveBeenCalledWith(expect.any(String), 'session_list');
    });
    it('la identidad sale de la sesión verificada, nunca de la consulta', async () => {
      await get(`?cursor=abc&limit=5`).expect(200);
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: 'acc', sessionId: 'cur' }),
        { cursor: 'abc', limit: '5' },
      );
    });
    it.each([['?cuenta=otra'], ['?limit=1&limit=2'], ['?cursor=a&cursor=b']])(
      'consulta no permitida %s: 400 sin tocar el servicio',
      async (q) => {
        const r = await get(q).expect(400);
        expect(r.body.code).toBe('INVALID_REQUEST');
        expect(list).not.toHaveBeenCalled();
      },
    );
    it('cuerpo en un GET: 400', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/me/sessions')
        .set('Authorization', 'Bearer x')
        .send({ a: 1 })
        .expect(400);
    });
    it('límite fuera de rango: 422', async () => {
      list.mockResolvedValue({ kind: 'rejected', code: 'VALIDATION_FAILED' });
      const r = await get('?limit=101').expect(422);
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.body.code).toBe('VALIDATION_FAILED');
    });
    it('cursor inválido: 400 INVALID_CURSOR', async () => {
      list.mockResolvedValue({ kind: 'rejected', code: 'INVALID_CURSOR' });
      expect((await get('?cursor=zzz').expect(400)).body.code).toBe(
        'INVALID_CURSOR',
      );
    });
    it('sin autenticación: 401 con WWW-Authenticate', async () => {
      verify.mockResolvedValue({
        ok: false,
        reason: 'MISSING_CREDENTIALS',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await request(app.getHttpServer())
        .get('/api/v1/me/sessions')
        .expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(list).not.toHaveBeenCalled();
    });
    it('si el servicio concluye 401 tras pasar la guarda, también lleva WWW-Authenticate', async () => {
      list.mockResolvedValue({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await get().expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.code).toBe('AUTHENTICATION_REQUIRED');
    });
    it('límite de solicitudes: 429 con Retry-After', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });
      const r = await get().expect(429);
      expect(r.headers['retry-after']).toBe('7');
      expect(list).not.toHaveBeenCalled();
    });
    it('un fallo interno no filtra detalles', async () => {
      list.mockRejectedValue(new Error('detalle secreto'));
      const r = await get().expect(500);
      expect(JSON.stringify(r.body)).not.toContain('secreto');
    });
  });

  describe('DELETE /me/sessions/{sessionId}', () => {
    it('204 sin cuerpo, sin caché y con Idempotency-Replayed', async () => {
      const r = await del().expect(204);
      expect(r.text).toBe('');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(revoke).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: 'acc', sessionId: 'cur' }),
        SID,
        KEY,
        expect.any(String),
      );
      expect(check).toHaveBeenCalledWith(expect.any(String), 'session_revoke');
    });
    it('repetición idempotente: Idempotency-Replayed true', async () => {
      revoke.mockResolvedValue({ kind: 'revoked', replayed: true });
      expect((await del().expect(204)).headers['idempotency-replayed']).toBe(
        'true',
      );
    });
    it.each([
      ['REAUTHENTICATION_REQUIRED', 403],
      ['RESOURCE_NOT_FOUND', 404],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['STATE_CONFLICT', 409],
    ])('%s -> %i problem+json', async (code, status) => {
      revoke.mockResolvedValue({ kind: 'rejected', code });
      const r = await del().expect(status);
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.body.code).toBe(code);
      expect(r.headers['idempotency-replayed']).toBeUndefined();
    });
    it('sesión solicitante revocada durante la solicitud: 401 con WWW-Authenticate', async () => {
      revoke.mockResolvedValue({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      const r = await del().expect(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
    });
    it('identificador no UUID: 400 sin tocar el servicio', async () => {
      expect((await del('no-es-uuid').expect(400)).body.code).toBe(
        'INVALID_REQUEST',
      );
      expect(revoke).not.toHaveBeenCalled();
    });
    it.each([
      ['sin clave', undefined],
      ['clave inválida', 'no-uuid'],
    ])('%s: 400', async (_n, key) => {
      const r = request(app.getHttpServer())
        .delete(`/api/v1/me/sessions/${SID}`)
        .set('Authorization', 'Bearer x');
      if (key) r.set('Idempotency-Key', key);
      await r.expect(400);
      expect(revoke).not.toHaveBeenCalled();
    });
    it('cuerpo o consulta en el DELETE: 400', async () => {
      await del().send({ a: 1 }).expect(400);
      await request(app.getHttpServer())
        .delete(`/api/v1/me/sessions/${SID}?x=1`)
        .set('Authorization', 'Bearer x')
        .set('Idempotency-Key', KEY)
        .expect(400);
      expect(revoke).not.toHaveBeenCalled();
    });
    it('sin autenticación: 401 y no revoca', async () => {
      verify.mockResolvedValue({
        ok: false,
        reason: 'MISSING_CREDENTIALS',
        code: 'AUTHENTICATION_REQUIRED',
      });
      await request(app.getHttpServer())
        .delete(`/api/v1/me/sessions/${SID}`)
        .set('Idempotency-Key', KEY)
        .expect(401);
      expect(revoke).not.toHaveBeenCalled();
    });
    it('límite de solicitudes: 429', async () => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 3 });
      await del().expect(429);
      expect(revoke).not.toHaveBeenCalled();
    });
    it('un fallo interno no filtra detalles', async () => {
      revoke.mockRejectedValue(new Error('detalle secreto'));
      const r = await del().expect(500);
      expect(JSON.stringify(r.body)).not.toContain('secreto');
    });
  });

  describe('validación de la consulta con el servicio real', () => {
    let real: INestApplication;
    const read = vi.fn();
    beforeEach(async () => {
      read.mockReset().mockRejectedValue(new Error('no debe llegar a la base'));
      const module = await Test.createTestingModule({
        controllers: [PlayerSessionsHttpController],
        providers: [
          {
            provide: PlayerSessionManagement,
            useValue: new PlayerSessionManagement({
              runner: { read, run: vi.fn() } as never,
              management: {} as never,
              sessions: {} as never,
              idempotency: {} as never,
            }),
          },
          { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
          { provide: PlayerSessionVerifier, useValue: { verify } },
          PlayerAuthGuard,
        ],
      }).compile();
      real = module.createNestApplication();
      await real.init();
    });
    afterEach(async () => {
      await real.close();
    });
    const getReal = (query: string) =>
      request(real.getHttpServer())
        .get(`/api/v1/me/sessions${query}`)
        .set('Authorization', 'Bearer x');

    it.each(['abc', '1.5', '0', '101', '-1', '', '1e2'])(
      'limit=%j es 422 VALIDATION_FAILED y no consulta la base',
      async (value) => {
        const r = await getReal(`?limit=${value}`).expect(422);
        expect(r.body.code).toBe('VALIDATION_FAILED');
        expect(read).not.toHaveBeenCalled();
      },
    );
    it.each(['!!!', 'a'.repeat(513), 'e30'])(
      'cursor=%s es 400 INVALID_CURSOR y no consulta la base',
      async (value) => {
        const r = await getReal(`?cursor=${value}`).expect(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
        expect(read).not.toHaveBeenCalled();
      },
    );
    it.each(['?otro=1', '?limit=1&limit=2', '?cursor=a&cursor=b'])(
      '%s es 400 INVALID_REQUEST',
      async (query) => {
        expect((await getReal(query).expect(400)).body.code).toBe(
          'INVALID_REQUEST',
        );
        expect(read).not.toHaveBeenCalled();
      },
    );
  });
});
