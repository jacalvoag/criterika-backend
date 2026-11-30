import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { AdminCardHttpController } from '../src/modules/content/admin-card-http.controller.js';
import { AdminCardService } from '../src/modules/content/admin-card.service.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const UNIT = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const CARD = '6b4e927a-b38f-4fc0-9294-d07182930415';
const MEDIA = '7c5fa38b-c490-4ad1-85a5-e8928a041526';
const KEY = '0192f3a4-7b5c-7d3e-9a1b-2c3d4e5f6a7b';
const stages = (flags = [true, true, true]) =>
  flags.map((habilitada, i) => ({
    etapa: i + 1,
    imagenMediaId: null,
    habilitada,
    costoGemas: [150, 350, 500][i],
  }));
const card = { id: CARD, unidadId: UNIT, version: 3, evoluciones: stages() };
const reason = { motivo: 'Motivo suficiente' };
const cardBody = {
  nombre: 'Carta',
  descripcion: 'Descripción',
  imagenBaseMediaId: MEDIA,
  evoluciones: [{ etapa: 1, imagenMediaId: MEDIA }],
};
const verified = (permissions: string[]) => ({
  ok: true,
  admin: {
    accountId: ADMIN,
    sessionId: 's1',
    actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
    identityConfirmedAt: null,
    permissions,
  },
});

describe('cartas administrativas (HTTP con guardas reales, servicio simulado)', () => {
  let app: INestApplication;
  const svc = {
    getByUnit: vi.fn(),
    get: vi.fn(),
    save: vi.fn(),
    publish: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    disableStage: vi.fn(),
    enableStage: vi.fn(),
  };
  const verify = vi.fn();
  const check = vi.fn();
  const saved = (body: unknown = card, replayed = false) => ({
    kind: 'saved',
    status: 200,
    body,
    replayed,
  });

  beforeEach(async () => {
    for (const fn of Object.values(svc)) fn.mockReset();
    svc.getByUnit.mockResolvedValue({ kind: 'ok', value: card });
    svc.get.mockResolvedValue({ kind: 'ok', value: card });
    for (const op of [
      'save',
      'publish',
      'disable',
      'enable',
      'disableStage',
      'enableStage',
    ] as const)
      svc[op].mockResolvedValue(saved());
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminCardHttpController],
      providers: [
        { provide: AdminCardService, useValue: svc },
        { provide: REGISTRATION_RATE_LIMITER, useValue: { check } },
        { provide: AdminSessionVerifier, useValue: { verify } },
        AdminAuthGuard,
        AdminPermissionGuard,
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
    [
      'GET carta de la unidad',
      `/units/${UNIT}/card`,
      svc.getByUnit,
      'admin_card_unit_detail',
    ],
    ['GET carta', `/cards/${CARD}`, svc.get, 'admin_card_detail'],
  ] as const;
  describe.each(reads)('%s', (_n, path, fn, limit) => {
    it('200 con ETag de la carta, no-store y X-Request-Id; parámetros 400; identificador 400', async () => {
      const r = await auth(http().get(`/api/v1/admin${path}`)).expect(200);
      expect(r.headers['etag']).toBe('"v3"');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(check.mock.calls.at(-1)![1]).toBe(limit);
      fn.mockClear();
      expect((await auth(http().get(`/api/v1/admin${path}?x=1`))).status).toBe(
        400,
      );
      expect(
        (
          await auth(
            http().get(
              `/api/v1/admin${path.replace(/[0-9a-f-]{36}/, 'basura')}`,
            ),
          )
        ).status,
      ).toBe(400);
      expect(fn).not.toHaveBeenCalled();
    });
    it('404, 401 con Bearer, 403 sin ADMIN_MANAGE y 429 antes de autenticar', async () => {
      fn.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(404);
      verify.mockResolvedValue({ ok: false });
      const anon = await auth(http().get(`/api/v1/admin${path}`));
      expect([anon.status, anon.headers['www-authenticate']]).toEqual([
        401,
        'Bearer',
      ]);
      verify.mockResolvedValue(verified(['AUTH_ADMIN', 'ADMIN_AUDIT_READ']));
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(403);
      verify.mockClear();
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(429);
      expect(verify).not.toHaveBeenCalled();
    });
  });

  const writes = [
    [
      'PUT guardar carta',
      'put',
      `/units/${UNIT}/card`,
      '"v7"',
      cardBody,
      svc.save,
      'admin_card_save',
    ],
    [
      'POST publicar carta',
      'post',
      `/cards/${CARD}/publish`,
      '"v3"',
      reason,
      svc.publish,
      'admin_card_publish',
    ],
    [
      'POST deshabilitar carta',
      'post',
      `/cards/${CARD}/disable`,
      '"v3"',
      reason,
      svc.disable,
      'admin_card_disable',
    ],
    [
      'POST habilitar carta',
      'post',
      `/cards/${CARD}/enable`,
      '"v3"',
      reason,
      svc.enable,
      'admin_card_enable',
    ],
    [
      'POST deshabilitar evolución',
      'post',
      `/cards/${CARD}/evolutions/1/disable`,
      '"v3"',
      reason,
      svc.disableStage,
      'admin_evolution_disable',
    ],
    [
      'POST habilitar evolución',
      'post',
      `/cards/${CARD}/evolutions/1/enable`,
      '"v3"',
      reason,
      svc.enableStage,
      'admin_evolution_enable',
    ],
  ] as const;

  describe.each(writes)('%s', (_n, method, path, match, payload, fn, limit) => {
    const send = (
      o: { key?: string | null; match?: string | null; body?: unknown } = {},
    ) => {
      let r = auth(http()[method](`/api/v1/admin${path}`));
      if (o.key !== null) r = r.set('Idempotency-Key', o.key ?? KEY);
      const m = o.match === undefined ? match : o.match;
      if (m) r = r.set('If-Match', m);
      return r.send(('body' in o ? o.body : payload) as object);
    };
    it('éxito con los encabezados del contrato y ETag de la carta devuelta', async () => {
      const r = await send();
      expect(r.status).toBe(200);
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.headers['etag']).toBe('"v3"');
      expect(fn.mock.calls[0][1]).toMatchObject({
        key: KEY,
        requestId: r.headers['x-request-id'],
      });
      expect(check.mock.calls.at(-1)![1]).toBe(limit);
    });
    it('repetición: Idempotency-Replayed true', async () => {
      fn.mockResolvedValue(saved(card, true));
      expect((await send()).headers['idempotency-replayed']).toBe('true');
    });
    it('sin clave o con clave inválida 400; parámetros 400; If-Match ausente 428 y mal formado 400; sin efectos', async () => {
      expect((await send({ key: null })).status).toBe(400);
      expect((await send({ key: 'corta' })).status).toBe(400);
      expect(
        (
          await auth(http()[method](`/api/v1/admin${path}?x=1`))
            .set('Idempotency-Key', KEY)
            .set('If-Match', match)
            .send(payload)
        ).status,
      ).toBe(400);
      expect((await send({ match: null })).status).toBe(428);
      for (const bad of ['W/"v3"', '*', '"v3", "v4"', '"v0"', 'v3'])
        expect((await send({ match: bad })).status, bad).toBe(400);
      expect(fn).not.toHaveBeenCalled();
    });
    it('401 con Bearer, 403 sin ADMIN_MANAGE y 429 antes de autenticar', async () => {
      verify.mockResolvedValue({ ok: false });
      const anon = await send();
      expect([anon.status, anon.headers['www-authenticate']]).toEqual([
        401,
        'Bearer',
      ]);
      verify.mockResolvedValue(
        verified(['AUTH_ADMIN', 'ADMIN_AUDIT_READ', 'ADMIN_PRIVACY']),
      );
      expect((await send()).status).toBe(403);
      verify.mockClear();
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      expect((await send()).status).toBe(429);
      expect(verify).not.toHaveBeenCalled();
      expect(fn).not.toHaveBeenCalled();
    });
    it.each([
      ['AUTHENTICATION_REQUIRED', 401],
      ['RESOURCE_NOT_FOUND', 404],
      ['IDEMPOTENCY_KEY_REUSED', 409],
      ['REQUEST_IN_PROGRESS', 409],
      ['STATE_CONFLICT', 409],
      ['STRUCTURE_LOCKED', 409],
      ['VERSION_CONFLICT', 412],
      ['VALIDATION_FAILED', 422],
    ])(
      'rechazo %s: %i, con errores solo cuando se envían',
      async (code, status) => {
        const errors = [
          {
            path: 'imagenBaseMediaId',
            code: 'MEDIA_NOT_FOUND',
            message: 'La imagen no existe.',
          },
        ];
        fn.mockResolvedValue({
          kind: 'rejected',
          code,
          ...(code === 'VALIDATION_FAILED' ? { errors } : {}),
        });
        const r = await send();
        expect(r.status).toBe(status);
        expect(r.body.code).toBe(code);
        expect(r.headers['content-type']).toMatch(/problem\+json/);
        expect(r.headers['etag'] ?? '').not.toMatch(/^"v/);
        if (code === 'VALIDATION_FAILED') expect(r.body.errors).toEqual(errors);
        else expect(r.body.errors).toBeUndefined();
        if (status === 401)
          expect(r.headers['www-authenticate']).toBe('Bearer');
        if (code === 'REQUEST_IN_PROGRESS')
          expect(r.headers['retry-after']).toBe('1');
      },
    );
  });

  it('cuerpos inválidos: 400 sin llamar al servicio', async () => {
    const put = (body: unknown) =>
      auth(http().put(`/api/v1/admin/units/${UNIT}/card`))
        .set('Idempotency-Key', KEY)
        .set('If-Match', '"v1"')
        .send(body as object);
    expect((await put({ nombre: 'N' })).status).toBe(400);
    expect((await put({ ...cardBody, extra: 1 })).status).toBe(400);
    expect((await put({ ...cardBody, imagenBaseMediaId: 'x' })).status).toBe(
      400,
    );
    expect(
      (
        await put({
          ...cardBody,
          evoluciones: [{ etapa: 4, imagenMediaId: MEDIA }],
        })
      ).status,
    ).toBe(400);
    expect((await put({ ...cardBody, nombre: ' ' })).status).toBe(422);
    const post = (path: string, body: unknown) =>
      auth(http().post(`/api/v1/admin${path}`))
        .set('Idempotency-Key', KEY)
        .set('If-Match', '"v1"')
        .send(body as object);
    expect((await post(`/cards/${CARD}/publish`, {})).status).toBe(400);
    expect((await post(`/cards/${CARD}/disable`, { motivo: 1 })).status).toBe(
      400,
    );
    for (const stage of ['0', '4', 'x', '1.5'])
      expect(
        (await post(`/cards/${CARD}/evolutions/${stage}/disable`, reason))
          .status,
        stage,
      ).toBe(400);
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });

  it('la etapa y el motivo llegan al servicio', async () => {
    await auth(http().post(`/api/v1/admin/cards/${CARD}/evolutions/2/disable`))
      .set('Idempotency-Key', KEY)
      .set('If-Match', '"v3"')
      .send(reason)
      .expect(200);
    expect(svc.disableStage).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      expect.objectContaining({
        id: CARD,
        stage: 2,
        motivo: reason.motivo,
        expectedVersion: 3n,
      }),
    );
  });

  it('la advertencia de etapas viaja en X-Admin-Warning solo al deshabilitar con etapas posteriores habilitadas, también en la repetición', async () => {
    const send = (stage: number, action: 'enable' | 'disable') =>
      auth(
        http().post(
          `/api/v1/admin/cards/${CARD}/evolutions/${stage}/${action}`,
        ),
      )
        .set('Idempotency-Key', KEY)
        .set('If-Match', '"v3"')
        .send(reason);
    svc.disableStage.mockResolvedValue(
      saved({ ...card, evoluciones: stages([false, true, true]) }),
    );
    expect((await send(1, 'disable')).headers['x-admin-warning']).toBe(
      'LATER_STAGES_UNREACHABLE',
    );
    svc.disableStage.mockResolvedValue(
      saved({ ...card, evoluciones: stages([false, true, true]) }, true),
    );
    const replay = await send(1, 'disable');
    expect([
      replay.headers['idempotency-replayed'],
      replay.headers['x-admin-warning'],
    ]).toEqual(['true', 'LATER_STAGES_UNREACHABLE']);
    svc.disableStage.mockResolvedValue(
      saved({ ...card, evoluciones: stages([true, true, false]) }),
    );
    expect(
      (await send(3, 'disable')).headers['x-admin-warning'],
    ).toBeUndefined();
    svc.enableStage.mockResolvedValue(
      saved({ ...card, evoluciones: stages([true, true, true]) }),
    );
    expect(
      (await send(1, 'enable')).headers['x-admin-warning'],
    ).toBeUndefined();
  });
});
