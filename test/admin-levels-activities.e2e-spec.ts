import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { AdminActivityHttpController } from '../src/modules/content/admin-activity-http.controller.js';
import { AdminActivityService } from '../src/modules/content/admin-activity.service.js';
import { AdminLevelHttpController } from '../src/modules/content/admin-level-http.controller.js';
import { AdminLevelService } from '../src/modules/content/admin-level.service.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const UNIT = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const LEVEL = '6b4e927a-b38f-4fc0-9294-d07182930415';
const ACTIVITY = '7c5fa38b-c490-4ad1-85a5-e8928a041526';
const GENERATION = '8d60b49c-d5a1-4be2-96b6-f9a39b152637';
const KEY = '0192f3a4-7b5c-7d3e-9a1b-2c3d4e5f6a7b';
const level = { id: LEVEL, unidadId: UNIT, nombre: 'N', version: 4 };
const activity = { id: ACTIVITY, nivelId: LEVEL, posicion: 1, version: 2 };
const levels = { items: [level], version: 9 };
const activities = { items: [activity], version: 5 };
const board = { id: GENERATION, actividadId: ACTIVITY, versionActividad: 7 };
const reason = { motivo: 'Motivo suficiente' };
const pair = (n: number) => ({
  id: `00000000-0000-4000-8000-00000000010${n}`,
  izquierda: 'Izq',
  derecha: 'Der',
});
const activityBody = {
  instrucciones: 'Encuentra las parejas.',
  contenido: { tipo: 'MEMORAMA', parejas: [pair(1), pair(2)] },
  criterio: { tipo: 'MEMORAMA', erroresPorPareja: 2 },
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

describe('niveles y actividades administrativos (HTTP con guardas reales, servicios simulados)', () => {
  let app: INestApplication;
  const levelSvc = {
    listByUnit: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    reorder: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    publish: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
  };
  const activitySvc = {
    listByLevel: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    reorder: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    generate: vi.fn(),
    approve: vi.fn(),
  };
  const verify = vi.fn();
  const check = vi.fn();
  const saved = (status: number, body: unknown, replayed = false) => ({
    kind: 'saved',
    status,
    body,
    replayed,
  });

  beforeEach(async () => {
    for (const fn of [
      ...Object.values(levelSvc),
      ...Object.values(activitySvc),
    ])
      fn.mockReset();
    levelSvc.listByUnit.mockResolvedValue({ kind: 'ok', value: levels });
    levelSvc.get.mockResolvedValue({ kind: 'ok', value: level });
    activitySvc.listByLevel.mockResolvedValue({
      kind: 'ok',
      value: activities,
    });
    activitySvc.get.mockResolvedValue({ kind: 'ok', value: activity });
    levelSvc.create.mockResolvedValue(saved(201, level));
    levelSvc.reorder.mockResolvedValue(saved(200, levels));
    for (const op of ['update', 'publish', 'disable', 'enable'] as const)
      levelSvc[op].mockResolvedValue(saved(200, level));
    levelSvc.remove.mockResolvedValue(saved(204, null));
    activitySvc.create.mockResolvedValue(saved(201, activity));
    activitySvc.reorder.mockResolvedValue(saved(200, activities));
    activitySvc.update.mockResolvedValue(saved(200, activity));
    activitySvc.remove.mockResolvedValue(saved(204, null));
    activitySvc.generate.mockResolvedValue(saved(201, board));
    activitySvc.approve.mockResolvedValue(saved(200, activity));
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminLevelHttpController, AdminActivityHttpController],
      providers: [
        { provide: AdminLevelService, useValue: levelSvc },
        { provide: AdminActivityService, useValue: activitySvc },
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
      'GET niveles de la unidad',
      `/units/${UNIT}/levels`,
      levelSvc.listByUnit,
      '"v9"',
      'admin_level_list',
    ],
    [
      'GET nivel',
      `/levels/${LEVEL}`,
      levelSvc.get,
      '"v4"',
      'admin_level_detail',
    ],
    [
      'GET actividades del nivel',
      `/levels/${LEVEL}/activities`,
      activitySvc.listByLevel,
      '"v5"',
      'admin_activity_list',
    ],
    [
      'GET actividad',
      `/activities/${ACTIVITY}`,
      activitySvc.get,
      '"v2"',
      'admin_activity_detail',
    ],
  ] as const;

  describe.each(reads)('%s', (_n, path, svc, etag, limit) => {
    it('200 con ETag, no-store y X-Request-Id; parámetros no declarados 400; identificador inválido 400', async () => {
      const r = await auth(http().get(`/api/v1/admin${path}`)).expect(200);
      expect(r.headers['etag']).toBe(etag);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(check.mock.calls.at(-1)![1]).toBe(limit);
      svc.mockClear();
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
      expect(svc).not.toHaveBeenCalled();
    });
    it('404 cuando el servicio no lo encuentra; 401 sin credencial; 403 sin ADMIN_MANAGE; 429 antes de autenticar', async () => {
      svc.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
      expect((await auth(http().get(`/api/v1/admin${path}`))).status).toBe(404);
      verify.mockResolvedValue({ ok: false });
      const anon = await auth(http().get(`/api/v1/admin${path}`));
      expect(anon.status).toBe(401);
      expect(anon.headers['www-authenticate']).toBe('Bearer');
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
      'POST crear nivel',
      'post',
      `/units/${UNIT}/levels`,
      '"v9"',
      { nombre: 'N', tipo: 'NORMAL' },
      levelSvc.create,
      201,
      '"v4"',
      'admin_level_create',
      false,
    ],
    [
      'POST reordenar niveles',
      'post',
      `/units/${UNIT}/levels/order`,
      '"v9"',
      { idsOrdenados: [LEVEL] },
      levelSvc.reorder,
      200,
      '"v9"',
      'admin_level_reorder',
      false,
    ],
    [
      'PATCH nivel',
      'patch',
      `/levels/${LEVEL}`,
      '"v4"',
      { nombre: 'X' },
      levelSvc.update,
      200,
      '"v4"',
      'admin_level_patch',
      false,
    ],
    [
      'DELETE nivel',
      'delete',
      `/levels/${LEVEL}`,
      '"v4"',
      undefined,
      levelSvc.remove,
      204,
      null,
      'admin_level_delete',
      false,
    ],
    [
      'POST publicar nivel',
      'post',
      `/levels/${LEVEL}/publish`,
      '"v4"',
      reason,
      levelSvc.publish,
      200,
      '"v4"',
      'admin_level_publish',
      false,
    ],
    [
      'POST deshabilitar nivel',
      'post',
      `/levels/${LEVEL}/disable`,
      '"v4"',
      reason,
      levelSvc.disable,
      200,
      '"v4"',
      'admin_level_disable',
      false,
    ],
    [
      'POST habilitar nivel',
      'post',
      `/levels/${LEVEL}/enable`,
      '"v4"',
      reason,
      levelSvc.enable,
      200,
      '"v4"',
      'admin_level_enable',
      false,
    ],
    [
      'POST crear actividad',
      'post',
      `/levels/${LEVEL}/activities`,
      '"v4"',
      activityBody,
      activitySvc.create,
      201,
      '"v2"',
      'admin_activity_create',
      false,
    ],
    [
      'POST reordenar actividades',
      'post',
      `/levels/${LEVEL}/activities/order`,
      '"v4"',
      { idsOrdenados: [ACTIVITY] },
      activitySvc.reorder,
      200,
      '"v5"',
      'admin_activity_reorder',
      false,
    ],
    [
      'PATCH actividad',
      'patch',
      `/activities/${ACTIVITY}`,
      '"v2"',
      { instrucciones: 'X' },
      activitySvc.update,
      200,
      '"v2"',
      'admin_activity_patch',
      false,
    ],
    [
      'DELETE actividad',
      'delete',
      `/activities/${ACTIVITY}`,
      '"v2"',
      undefined,
      activitySvc.remove,
      204,
      null,
      'admin_activity_delete',
      false,
    ],
    [
      'POST generar tablero',
      'post',
      `/activities/${ACTIVITY}/board-generations`,
      '"v2"',
      undefined,
      activitySvc.generate,
      201,
      '"v7"',
      'admin_board_generate',
      true,
    ],
    [
      'POST aprobar tablero',
      'post',
      `/activities/${ACTIVITY}/board-approval`,
      '"v2"',
      { generacionId: GENERATION },
      activitySvc.approve,
      200,
      '"v2"',
      'admin_board_approve',
      false,
    ],
  ] as const;

  describe.each(writes)(
    '%s',
    (_n, method, path, match, payload, svc, status, etag, limit, noBody) => {
      const send = (
        o: { key?: string | null; match?: string | null; body?: unknown } = {},
      ) => {
        let r = auth(http()[method](`/api/v1/admin${path}`));
        if (o.key !== null) r = r.set('Idempotency-Key', o.key ?? KEY);
        const m = o.match === undefined ? match : o.match;
        if (m) r = r.set('If-Match', m);
        const body = 'body' in o ? o.body : payload;
        return body === undefined ? r : r.send(body as object);
      };

      it('éxito con los encabezados del contrato', async () => {
        const r = await send();
        expect(r.status).toBe(status);
        expect(r.headers['idempotency-replayed']).toBe('false');
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
        if (etag === null) expect(r.text).toBe('');
        else expect(r.headers['etag']).toBe(etag);
        if (noBody) expect(r.body).not.toHaveProperty('versionActividad');
        expect(svc.mock.calls[0][1]).toMatchObject({
          key: KEY,
          requestId: r.headers['x-request-id'],
        });
        expect(check.mock.calls.at(-1)![1]).toBe(limit);
      });
      it('sin Idempotency-Key o con clave inválida 400; parámetros de consulta 400; sin efectos', async () => {
        expect((await send({ key: null })).status).toBe(400);
        expect((await send({ key: 'corta' })).status).toBe(400);
        const q = await auth(http()[method](`/api/v1/admin${path}?x=1`))
          .set('Idempotency-Key', KEY)
          .set('If-Match', match)
          .send((payload ?? undefined) as object);
        expect(q.status).toBe(400);
        expect(svc).not.toHaveBeenCalled();
      });
      it('If-Match ausente 428; débil, comodín, lista o mal formado 400', async () => {
        expect((await send({ match: null })).status).toBe(428);
        for (const bad of ['W/"v3"', '*', '"v3", "v4"', '"v0"', 'v3'])
          expect((await send({ match: bad })).status, bad).toBe(400);
        expect(svc).not.toHaveBeenCalled();
      });
      it('sin credencial 401 con Bearer; sin ADMIN_MANAGE 403; límite 429 antes de autenticar', async () => {
        verify.mockResolvedValue({ ok: false });
        const anon = await send();
        expect(anon.status).toBe(401);
        expect(anon.headers['www-authenticate']).toBe('Bearer');
        verify.mockResolvedValue(
          verified(['AUTH_ADMIN', 'ADMIN_AUDIT_READ', 'ADMIN_PRIVACY']),
        );
        expect((await send()).status).toBe(403);
        verify.mockClear();
        check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
        expect((await send()).status).toBe(429);
        expect(verify).not.toHaveBeenCalled();
        expect(svc).not.toHaveBeenCalled();
      });
      it('repetición: Idempotency-Replayed true', async () => {
        svc.mockResolvedValue({
          kind: 'saved',
          status,
          body:
            status === 204
              ? null
              : (svc.mock.results[0]?.value ?? { version: 1 }),
          replayed: true,
        });
        svc.mockResolvedValue(
          saved(
            status,
            status === 204 ? null : { version: 1, versionActividad: 7 },
            true,
          ),
        );
        expect((await send()).headers['idempotency-replayed']).toBe('true');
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
        async (code, st) => {
          const errors = [
            {
              path: 'actividades',
              code: 'TOO_FEW_ACTIVITIES',
              message: 'Faltan actividades.',
            },
          ];
          svc.mockResolvedValue({
            kind: 'rejected',
            code,
            ...(code === 'VALIDATION_FAILED' ? { errors } : {}),
          });
          const r = await send();
          expect(r.status).toBe(st);
          expect(r.body.code).toBe(code);
          expect(r.headers['content-type']).toMatch(/problem\+json/);
          expect(r.headers['etag'] ?? '').not.toMatch(/^"v/);
          if (code === 'VALIDATION_FAILED')
            expect(r.body.errors).toEqual(errors);
          else expect(r.body.errors).toBeUndefined();
          if (st === 401) expect(r.headers['www-authenticate']).toBe('Bearer');
          if (code === 'REQUEST_IN_PROGRESS')
            expect(r.headers['retry-after']).toBe('1');
        },
      );
    },
  );

  it('cuerpos inválidos: 400 sin llamar al servicio', async () => {
    const post = (path: string, body: unknown) =>
      auth(http().post(`/api/v1/admin${path}`))
        .set('Idempotency-Key', KEY)
        .set('If-Match', '"v1"')
        .send(body as object);
    expect((await post(`/units/${UNIT}/levels`, { nombre: 'N' })).status).toBe(
      400,
    );
    expect(
      (
        await post(`/units/${UNIT}/levels`, {
          nombre: 'N',
          tipo: 'NORMAL',
          x: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(`/units/${UNIT}/levels/order`, { idsOrdenados: 'x' })).status,
    ).toBe(400);
    expect((await post(`/levels/${LEVEL}/publish`, {})).status).toBe(400);
    expect(
      (
        await post(`/activities/${ACTIVITY}/board-approval`, {
          generacionId: 'x',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(`/activities/${ACTIVITY}/board-approval`, {
          generacionId: GENERATION,
          otro: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(`/levels/${LEVEL}/activities`, { ...activityBody, extra: 1 }))
        .status,
    ).toBe(400);
    const patch = await auth(http().patch(`/api/v1/admin/levels/${LEVEL}`))
      .set('Idempotency-Key', KEY)
      .set('If-Match', '"v1"')
      .send({});
    expect(patch.status).toBe(400);
    for (const fn of [
      ...Object.values(levelSvc),
      ...Object.values(activitySvc),
    ])
      expect(fn).not.toHaveBeenCalled();
  });

  it('la generación de tablero no expone versionActividad y la aprobación entrega la actividad actualizada', async () => {
    const generated = await auth(
      http().post(`/api/v1/admin/activities/${ACTIVITY}/board-generations`),
    )
      .set('Idempotency-Key', KEY)
      .set('If-Match', '"v2"');
    expect(generated.body).toEqual({ id: GENERATION, actividadId: ACTIVITY });
    expect(activitySvc.generate).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      expect.objectContaining({ id: ACTIVITY, expectedVersion: 2n }),
    );
  });
});
