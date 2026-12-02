import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AdminPlayerHttpController } from '../src/modules/accounts/admin-player-http.controller.js';
import { AdminPlayerService } from '../src/modules/accounts/admin-player.service.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminRecentIdentityGuard } from '../src/modules/security/admin-recent-identity.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const CASE = '6b4e927a-b38f-4fc0-9294-d07182930415';
const KEY = '0192f3a4-7b5c-7d3e-9a1b-2c3d4e5f6a7b';
const MOTIVO = 'Motivo suficiente del caso.';
const verified = (
  permissions: string[],
  identityConfirmedAt: Date | null = new Date(),
) => ({
  ok: true,
  admin: {
    accountId: ADMIN,
    sessionId: 's1',
    actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
    identityConfirmedAt,
    permissions,
  },
});

describe('jugadores administrativos (HTTP con guardas reales, servicio simulado)', () => {
  let app: INestApplication;
  const svc = {
    list: vi.fn(),
    get: vi.fn(),
    movements: vi.fn(),
    accessPersonalData: vi.fn(),
    accessLegalAcceptances: vi.fn(),
    adjustGems: vi.fn(),
    adjustXp: vi.fn(),
    adjustLives: vi.fn(),
    correctProgress: vi.fn(),
  };
  const verify = vi.fn();
  const check = vi.fn();
  const saved = (
    status = 201,
    body: unknown = { id: CASE },
    replayed = false,
  ) => ({ kind: 'saved', status, body, replayed });

  beforeEach(async () => {
    for (const fn of Object.values(svc)) fn.mockReset();
    svc.list.mockResolvedValue({
      kind: 'ok',
      value: { items: [], nextCursor: null },
    });
    svc.get.mockResolvedValue({ kind: 'ok', value: { jugador: {} } });
    svc.movements.mockResolvedValue({
      kind: 'ok',
      value: { items: [], nextCursor: null },
    });
    svc.accessPersonalData.mockResolvedValue(saved(200, { id: PLAYER }));
    for (const op of [
      'adjustGems',
      'adjustXp',
      'adjustLives',
      'correctProgress',
    ] as const)
      svc[op].mockResolvedValue(saved());
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminPlayerHttpController],
      providers: [
        { provide: AdminPlayerService, useValue: svc },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: AdminSessionVerifier, useValue: { verify } },
        AdminAuthGuard,
        AdminPermissionGuard,
        AdminRecentIdentityGuard,
        RegistrationRateLimitGuard,
        { provide: APP_FILTER, useClass: InvalidRequestFilter },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(() => app.close());

  const http = () => request(app.getHttpServer());
  const auth = <T extends request.Test>(r: T) =>
    r.set('Authorization', 'Bearer x');

  const reads = [
    ['GET jugadores', '/players', svc.list, 'admin_player_list'],
    ['GET jugador', `/players/${PLAYER}`, svc.get, 'admin_player_detail'],
    [
      'GET movimientos de gemas',
      `/players/${PLAYER}/gem-movements`,
      svc.movements,
      'admin_player_gem_movements',
    ],
  ] as const;
  describe.each(reads)('%s', (_n, path, fn, limit) => {
    it('200 sin ETag, no-store y X-Request-Id; parámetros no declarados 400; identificador 400', async () => {
      const r = await auth(http().get(`/api/v1/admin${path}`)).expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(check.mock.calls.at(-1)![1]).toBe(limit);
      fn.mockClear();
      expect((await auth(http().get(`/api/v1/admin${path}?x=1`))).status).toBe(
        400,
      );
      if (path.includes(PLAYER))
        expect(
          (
            await auth(
              http().get(`/api/v1/admin${path.replace(PLAYER, 'basura')}`),
            )
          ).status,
        ).toBe(400);
      expect(fn).not.toHaveBeenCalled();
    });
    it('una lectura no exige confirmación de identidad reciente', async () => {
      verify.mockResolvedValue(verified(['ADMIN_MANAGE'], null));
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(200);
    });
    it('401 con Bearer, 403 sin ADMIN_MANAGE y 429 antes de autenticar', async () => {
      verify.mockResolvedValue({ ok: false });
      const anon = await auth(http().get(`/api/v1/admin${path}`));
      expect([anon.status, anon.headers['www-authenticate']]).toEqual([
        401,
        'Bearer',
      ]);
      verify.mockResolvedValue(verified(['AUTH_ADMIN', 'ADMIN_PRIVACY']));
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(403);
      verify.mockClear();
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(429);
      expect(verify).not.toHaveBeenCalled();
    });
  });

  it('GET jugadores: 404 del detalle, cursor inválido 400 y consulta fuera de rango 422', async () => {
    svc.get.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    expect(
      (await auth(http().get(`/api/v1/admin/players/${PLAYER}`))).status,
    ).toBe(404);
    svc.list.mockResolvedValue({ kind: 'rejected', code: 'INVALID_CURSOR' });
    const bad = await auth(http().get('/api/v1/admin/players?cursor=x'));
    expect([bad.status, bad.body.code]).toEqual([400, 'INVALID_CURSOR']);
    svc.list.mockClear();
    for (const query of ['limit=0', 'limit=101', 'estado=OTRA', 'q='])
      expect(
        (await auth(http().get(`/api/v1/admin/players?${query}`))).status,
        query,
      ).toBe(422);
    expect(svc.list).not.toHaveBeenCalled();
  });

  it('GET jugadores entrega al servicio los filtros normalizados', async () => {
    await auth(
      http().get('/api/v1/admin/players?q=Ana&estado=SUSPENDIDA&limit=5'),
    ).expect(200);
    expect(svc.list.mock.calls[0][2]).toEqual({
      q: 'Ana',
      estado: 'SUSPENDIDA',
      limit: 5,
      cursor: undefined,
    });
  });

  const adjustment = { cantidad: 10, motivo: MOTIVO };
  const writes = [
    [
      'POST historial de aceptaciones legales',
      'legal-acceptance-accesses',
      { motivo: MOTIVO, solicitudPrivacidadId: null, limit: 20 },
      svc.accessLegalAcceptances,
      'admin_player_legal_acceptance_access',
      200,
    ],
    [
      'POST acceso a datos personales',
      'personal-data-accesses',
      { motivo: MOTIVO, solicitudPrivacidadId: null },
      svc.accessPersonalData,
      'admin_player_personal_access',
      200,
    ],
    [
      'POST ajuste de gemas',
      'gem-adjustments',
      adjustment,
      svc.adjustGems,
      'admin_player_gem_adjust',
      201,
    ],
    [
      'POST ajuste de XP',
      'xp-adjustments',
      adjustment,
      svc.adjustXp,
      'admin_player_xp_adjust',
      201,
    ],
    [
      'POST ajuste de vidas',
      'life-adjustments',
      { cantidad: -1, motivo: MOTIVO },
      svc.adjustLives,
      'admin_player_life_adjust',
      201,
    ],
    [
      'POST corrección de progreso',
      'progress-corrections',
      { intentoAprobadoId: CASE, motivo: MOTIVO },
      svc.correctProgress,
      'admin_player_progress_correct',
      201,
    ],
  ] as const;

  describe.each(writes)('%s', (_n, segment, payload, fn, limit, status) => {
    const path = `/api/v1/admin/players/${PLAYER}/${segment}`;
    const send = (
      o: { key?: string | null; body?: unknown; path?: string } = {},
    ) => {
      let r = auth(http().post(o.path ?? path));
      if (o.key !== null) r = r.set('Idempotency-Key', o.key ?? KEY);
      return r.send(('body' in o ? o.body : payload) as object);
    };
    beforeEach(() => {
      fn.mockResolvedValue(
        saved(
          status,
          segment === 'personal-data-accesses' ? { id: PLAYER } : {},
        ),
      );
    });
    it('éxito con los encabezados del contrato, autor de la sesión y huella sin ETag', async () => {
      const r = await send();
      expect(r.status).toBe(status);
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.headers['etag']).toBeUndefined();
      expect(fn.mock.calls[0][0]).toMatchObject({ accountId: ADMIN });
      expect(fn.mock.calls[0][1]).toMatchObject({
        playerId: PLAYER,
        key: KEY,
        requestId: r.headers['x-request-id'],
      });
      expect(check.mock.calls.at(-1)![1]).toBe(limit);
    });
    it('repetición: Idempotency-Replayed true', async () => {
      fn.mockResolvedValue(saved(status, {}, true));
      expect((await send()).headers['idempotency-replayed']).toBe('true');
    });
    it('el autor no se puede indicar en el cuerpo: administradorId es 400', async () => {
      const r = await send({
        body: { ...(payload as object), administradorId: ADMIN },
      });
      expect(r.status).toBe(400);
      expect(fn).not.toHaveBeenCalled();
    });
    it('sin clave o con clave inválida 400; parámetros 400; identificador 400; sin efectos', async () => {
      expect((await send({ key: null })).status).toBe(400);
      expect((await send({ key: 'corta' })).status).toBe(400);
      expect((await send({ path: `${path}?x=1` })).status).toBe(400);
      expect(
        (await send({ path: path.replace(PLAYER, 'basura') })).status,
      ).toBe(400);
      expect(fn).not.toHaveBeenCalled();
    });
    it('sin confirmación de identidad reciente: 403 REAUTHENTICATION_REQUIRED antes de validar nada', async () => {
      for (const at of [null, new Date(Date.now() - 5 * 60 * 1000 - 1)]) {
        verify.mockResolvedValue(verified(['ADMIN_MANAGE'], at));
        const r = await send({ key: null, body: {} });
        expect([r.status, r.body.code]).toEqual([
          403,
          'REAUTHENTICATION_REQUIRED',
        ]);
        expect(r.headers['content-type']).toMatch(/problem\+json/);
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      }
      expect(fn).not.toHaveBeenCalled();
    });
    it('el permiso se comprueba antes de la confirmación de identidad: sin ADMIN_MANAGE 403 distinto', async () => {
      verify.mockResolvedValue(verified(['ADMIN_AUDIT_READ'], null));
      const r = await send();
      expect(r.status).toBe(403);
      expect(r.body.code).not.toBe('REAUTHENTICATION_REQUIRED');
    });
    it('401 con Bearer y 429 antes de autenticar', async () => {
      verify.mockResolvedValue({ ok: false });
      const anon = await send();
      expect([anon.status, anon.headers['www-authenticate']]).toEqual([
        401,
        'Bearer',
      ]);
      verify.mockClear();
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      expect((await send()).status).toBe(429);
      expect(verify).not.toHaveBeenCalled();
      expect(fn).not.toHaveBeenCalled();
    });
    it.each([
      ['AUTHENTICATION_REQUIRED', 401],
      ['REAUTHENTICATION_REQUIRED', 403],
      ['RESOURCE_NOT_FOUND', 404],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['STATE_CONFLICT', 409],
      ['INSUFFICIENT_GEMS', 409],
      ['LIFE_CAP_EXCEEDED', 409],
      ['VALIDATION_FAILED', 422],
    ])('rechazo %s: %i', async (code, expected) => {
      fn.mockResolvedValue({ kind: 'rejected', code });
      const r = await send();
      expect(r.status).toBe(expected);
      expect(r.body.code).toBe(code);
      expect(r.headers['content-type']).toMatch(/problem\+json/);
      if (expected === 401)
        expect(r.headers['www-authenticate']).toBe('Bearer');
      if (code === 'REQUEST_IN_PROGRESS')
        expect(r.headers['retry-after']).toBe('1');
    });
  });

  it('ajustes: cuerpos inválidos 400 y reglas incumplidas 422, sin llamar al servicio', async () => {
    const post = (segment: string, body: unknown) =>
      auth(http().post(`/api/v1/admin/players/${PLAYER}/${segment}`))
        .set('Idempotency-Key', KEY)
        .send(body as object);
    expect((await post('gem-adjustments', { motivo: MOTIVO })).status).toBe(
      400,
    );
    expect(
      (await post('gem-adjustments', { cantidad: '1', motivo: MOTIVO })).status,
    ).toBe(400);
    expect(
      (await post('gem-adjustments', { cantidad: 1.5, motivo: MOTIVO })).status,
    ).toBe(400);
    expect(
      (await post('gem-adjustments', { cantidad: 0, motivo: MOTIVO })).status,
    ).toBe(422);
    expect(
      (await post('gem-adjustments', { cantidad: 100001, motivo: MOTIVO }))
        .status,
    ).toBe(422);
    expect(
      (await post('life-adjustments', { cantidad: 6, motivo: MOTIVO })).status,
    ).toBe(422);
    expect(
      (await post('life-adjustments', { cantidad: -5, motivo: 'corto' }))
        .status,
    ).toBe(422);
    expect(
      (
        await post('xp-adjustments', {
          cantidad: 1,
          motivo: MOTIVO,
          casoRevisionId: 'x',
        })
      ).status,
    ).toBe(400);
    expect(
      (await post('progress-corrections', { motivo: MOTIVO })).status,
    ).toBe(400);
    expect(
      (await post('personal-data-accesses', { motivo: MOTIVO })).status,
    ).toBe(400);
    expect(
      (
        await post('personal-data-accesses', {
          motivo: 'corto',
          solicitudPrivacidadId: null,
        })
      ).status,
    ).toBe(422);
    for (const fn of [
      svc.adjustGems,
      svc.adjustXp,
      svc.adjustLives,
      svc.correctProgress,
      svc.accessPersonalData,
    ])
      expect(fn).not.toHaveBeenCalled();
  });

  it('el límite de gemas y el de vidas son distintos', async () => {
    const post = (segment: string, cantidad: number) =>
      auth(http().post(`/api/v1/admin/players/${PLAYER}/${segment}`))
        .set('Idempotency-Key', KEY)
        .send({ cantidad, motivo: MOTIVO });
    expect((await post('gem-adjustments', 100000)).status).toBe(201);
    expect((await post('life-adjustments', 5)).status).toBe(201);
    expect((await post('life-adjustments', 6)).status).toBe(422);
  });
});
