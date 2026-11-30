import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { AdminUnitHttpController } from '../src/modules/content/admin-unit-http.controller.js';
import { AdminUnitService } from '../src/modules/content/admin-unit.service.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const UNIT = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const UNIT_2 = '6b4e927a-b38f-4fc0-9294-d07182930415';
const KEY = '0192f3a4-7b5c-7d3e-9a1b-2c3d4e5f6a7b';
const unit = {
  id: UNIT,
  nombre: 'N',
  descripcion: 'D',
  orden: 1,
  estado: 'BORRADOR',
  estructuraFijada: false,
  cartaId: null,
  nivelesIds: [],
  advertencias: [],
  version: 3,
};
const catalog = { items: [unit], nextCursor: null, versionCatalogo: 777 };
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
const reason = { motivo: 'Motivo suficiente' };

describe('/admin/units (HTTP con guardas reales, servicio simulado)', () => {
  let app: INestApplication;
  const svc = {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    publish: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    reorder: vi.fn(),
  };
  const verify = vi.fn();
  const check = vi.fn();
  const saved = (status = 200, body: unknown = unit, replayed = false) => ({
    kind: 'saved',
    status,
    body,
    replayed,
  });

  beforeEach(async () => {
    for (const fn of Object.values(svc)) fn.mockReset();
    svc.list.mockResolvedValue({ kind: 'ok', value: catalog });
    svc.get.mockResolvedValue({ kind: 'ok', value: unit });
    svc.create.mockResolvedValue(saved(201));
    for (const op of ['update', 'publish', 'disable', 'enable'] as const)
      svc[op].mockResolvedValue(saved());
    svc.remove.mockResolvedValue(saved(204, null));
    svc.reorder.mockResolvedValue(saved(200, catalog));
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminUnitHttpController],
      providers: [
        { provide: AdminUnitService, useValue: svc },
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
  const write = (
    method: 'post' | 'patch' | 'delete',
    path: string,
    o: { key?: string | null; match?: string | null; body?: unknown } = {},
  ) => {
    let r = auth(http()[method](`/api/v1/admin/units${path}`));
    if (o.key !== null) r = r.set('Idempotency-Key', o.key ?? KEY);
    if (o.match) r = r.set('If-Match', o.match);
    return o.body === undefined ? r : r.send(o.body as object);
  };
  const common = (r: request.Response) => {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  };

  const writes = [
    [
      'POST crear',
      'post',
      '',
      undefined,
      { nombre: 'N', descripcion: 'D' },
      'create',
      'admin_unit_create',
      false,
    ],
    [
      'POST reordenar',
      'post',
      '/order',
      '"v777"',
      { idsOrdenados: [UNIT] },
      'reorder',
      'admin_unit_reorder',
      true,
    ],
    [
      'PATCH corregir',
      'patch',
      `/${UNIT}`,
      '"v3"',
      { nombre: 'X' },
      'update',
      'admin_unit_patch',
      false,
    ],
    [
      'POST publicar',
      'post',
      `/${UNIT}/publish`,
      '"v3"',
      reason,
      'publish',
      'admin_unit_publish',
      false,
    ],
    [
      'POST deshabilitar',
      'post',
      `/${UNIT}/disable`,
      '"v3"',
      reason,
      'disable',
      'admin_unit_disable',
      false,
    ],
    [
      'POST habilitar',
      'post',
      `/${UNIT}/enable`,
      '"v3"',
      reason,
      'enable',
      'admin_unit_enable',
      false,
    ],
    [
      'DELETE eliminar',
      'delete',
      `/${UNIT}`,
      '"v3"',
      undefined,
      'remove',
      'admin_unit_delete',
      false,
    ],
  ] as const;

  it('lista: 200, ETag del catálogo y solo cursor y limit', async () => {
    const r = await auth(http().get('/api/v1/admin/units?limit=5'))
      .set('If-None-Match', '"v777"')
      .expect(200);
    expect(r.body).toEqual(catalog);
    expect(r.headers['etag']).toBe('"v777"');
    common(r);
    expect(svc.list).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      r.headers['x-request-id'],
      { limit: 5, cursor: undefined },
    );
  });
  it.each(['?x=1', '?q=a', '?limit=1&limit=2', '?limit[a]=1'])(
    'lista %s: 400',
    async (query) => {
      expect(
        (await auth(http().get(`/api/v1/admin/units${query}`))).status,
      ).toBe(400);
      expect(svc.list).not.toHaveBeenCalled();
    },
  );
  it.each(['?limit=0', '?limit=101'])('lista %s: 422', async (query) => {
    expect((await auth(http().get(`/api/v1/admin/units${query}`))).status).toBe(
      422,
    );
  });
  it('cursor inválido: 400 INVALID_CURSOR', async () => {
    svc.list.mockResolvedValue({ kind: 'rejected', code: 'INVALID_CURSOR' });
    const r = await auth(http().get('/api/v1/admin/units?cursor=zzz'));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('INVALID_CURSOR');
  });
  it('detalle: ETag de la versión de la unidad; id inválido 400; ausente 404', async () => {
    const r = await auth(http().get(`/api/v1/admin/units/${UNIT}`)).expect(200);
    expect(r.headers['etag']).toBe('"v3"');
    expect(r.body).toEqual(unit);
    expect((await auth(http().get('/api/v1/admin/units/order'))).status).toBe(
      400,
    );
    expect(
      (await auth(http().get(`/api/v1/admin/units/${UNIT}?x=1`))).status,
    ).toBe(400);
    svc.get.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    expect(
      (await auth(http().get(`/api/v1/admin/units/${UNIT_2}`))).status,
    ).toBe(404);
  });

  describe.each(writes)(
    '%s',
    (_n, method, path, match, payload, op, limit, catalogEtag) => {
      const send = (o: Parameters<typeof write>[2] = {}) =>
        write(method, path, { match, body: payload, ...o });

      it('éxito con encabezados del contrato', async () => {
        const r = await send();
        expect(r.status).toBe(
          op === 'create' ? 201 : op === 'remove' ? 204 : 200,
        );
        expect(r.headers['idempotency-replayed']).toBe('false');
        common(r);
        if (op === 'remove') expect(r.text).toBe('');
        else expect(r.headers['etag']).toBe(catalogEtag ? '"v777"' : '"v3"');
        expect(svc[op].mock.calls[0][1]).toMatchObject({
          key: KEY,
          requestId: r.headers['x-request-id'],
        });
      });
      it('repetición: Idempotency-Replayed true', async () => {
        svc[op].mockResolvedValue(
          saved(
            op === 'create' ? 201 : op === 'remove' ? 204 : 200,
            op === 'remove' ? null : op === 'reorder' ? catalog : unit,
            true,
          ),
        );
        expect((await send()).headers['idempotency-replayed']).toBe('true');
      });
      it('sin Idempotency-Key o con clave inválida: 400 sin escribir', async () => {
        expect((await send({ key: null })).status).toBe(400);
        expect((await send({ key: 'corta' })).status).toBe(400);
        expect(svc[op]).not.toHaveBeenCalled();
      });
      it('parámetros de consulta: 400 sin escribir', async () => {
        const r = await auth(http()[method](`/api/v1/admin/units${path}?x=1`))
          .set('Idempotency-Key', KEY)
          .set('If-Match', match ?? '"v1"')
          .send((payload ?? undefined) as object);
        expect(r.status).toBe(400);
        expect(svc[op]).not.toHaveBeenCalled();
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
        const limited = await send();
        expect(limited.status).toBe(429);
        expect(verify).not.toHaveBeenCalled();
        expect(svc[op]).not.toHaveBeenCalled();
        expect(check.mock.calls.at(-1)![1]).toBe(limit);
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
        'rechazo %s: %i, con errores solo cuando la operación los envía',
        async (code, status) => {
          const errors = [
            {
              path: 'unidad',
              code: 'NO_LEVELS',
              message: 'La unidad no tiene niveles.',
            },
          ];
          svc[op].mockResolvedValue({
            kind: 'rejected',
            code,
            ...(code === 'VALIDATION_FAILED' ? { errors } : {}),
          });
          const r = await send();
          expect(r.status).toBe(status);
          expect(r.body.code).toBe(code);
          expect(r.headers['content-type']).toMatch(/problem\+json/);
          expect(r.headers['etag'] ?? '').not.toMatch(/^"v/);
          if (code === 'VALIDATION_FAILED')
            expect(r.body.errors).toEqual(errors);
          else expect(r.body.errors).toBeUndefined();
          if (status === 401)
            expect(r.headers['www-authenticate']).toBe('Bearer');
          if (code === 'REQUEST_IN_PROGRESS')
            expect(r.headers['retry-after']).toBe('1');
        },
      );
      if (op !== 'create') {
        it('If-Match ausente 428; débil, comodín, lista o mal formado 400', async () => {
          expect((await send({ match: null })).status).toBe(428);
          for (const bad of ['W/"v3"', '*', '"v3", "v4"', '"v0"', 'v3'])
            expect((await send({ match: bad })).status, bad).toBe(400);
          expect(svc[op]).not.toHaveBeenCalled();
        });
      }
      if (op !== 'create' && op !== 'reorder') {
        it('id que no es UUID: 400', async () => {
          expect(
            (
              await write(method, path.replace(UNIT, 'no-es-uuid'), {
                match,
                body: payload,
              })
            ).status,
          ).toBe(400);
          expect(svc[op]).not.toHaveBeenCalled();
        });
      }
      if (payload !== undefined) {
        it('cuerpo inválido 400 y regla rota 422, sin escribir', async () => {
          expect((await send({ body: { desconocido: 1 } })).status).toBe(400);
          const rule =
            op === 'create'
              ? { nombre: '', descripcion: 'D' }
              : op === 'update'
                ? { nombre: '' }
                : op === 'reorder'
                  ? { idsOrdenados: [] }
                  : { motivo: 'corto' };
          expect((await send({ body: rule })).status).toBe(422);
          expect(svc[op]).not.toHaveBeenCalled();
        });
      } else {
        it('no admite cuerpo', async () => {
          const r = await auth(http().delete(`/api/v1/admin/units/${UNIT}`))
            .set('Idempotency-Key', KEY)
            .set('If-Match', '"v3"')
            .send({ a: 1 });
          expect(r.status).toBe(400);
          expect(svc.remove).not.toHaveBeenCalled();
        });
      }
    },
  );

  it('reordenar entrega los ids normalizados y la versión del catálogo como bigint', async () => {
    await write('post', '/order', {
      match: '"v99999999999999999999"',
      body: { idsOrdenados: [UNIT.toUpperCase(), UNIT_2] },
    }).expect(200);
    expect(svc.reorder.mock.calls[0][1]).toMatchObject({
      ids: [UNIT, UNIT_2],
      expectedVersion: 99999999999999999999n,
    });
  });
  it('los ids repetidos al reordenar son 422 y no llegan al servicio', async () => {
    expect(
      (
        await write('post', '/order', {
          match: '"v1"',
          body: { idsOrdenados: [UNIT, UNIT.toUpperCase()] },
        })
      ).status,
    ).toBe(422);
    expect(svc.reorder).not.toHaveBeenCalled();
  });
  it('la ruta fija /order no se confunde con un id', async () => {
    await write('post', '/order', {
      match: '"v1"',
      body: { idsOrdenados: [UNIT] },
    }).expect(200);
    expect(svc.reorder).toHaveBeenCalledTimes(1);
    expect(svc.publish).not.toHaveBeenCalled();
  });
  it('cada ruta usa su operación de límite', async () => {
    await auth(http().get('/api/v1/admin/units'));
    await auth(http().get(`/api/v1/admin/units/${UNIT}`));
    expect(check.mock.calls.map((c) => c[1])).toEqual([
      'admin_unit_list',
      'admin_unit_detail',
    ]);
  });
});
