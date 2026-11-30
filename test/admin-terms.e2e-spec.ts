import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { RegistrationRateLimitGuard } from '../src/modules/auth/registration-rate-limit.guard.js';
import { AdminTermHttpController } from '../src/modules/dictionary/admin-term-http.controller.js';
import { AdminTermService } from '../src/modules/dictionary/admin-term.service.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
} from '../src/modules/security/admin-auth.guard.js';
import { AdminSessionVerifier } from '../src/modules/security/admin-session-verifier.js';
import { InvalidRequestFilter } from '../src/modules/system/invalid-request.filter.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const TERM = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const KEY = '0192f3a4-7b5c-7d3e-9a1b-2c3d4e5f6a7b';
const term = {
  id: TERM,
  nombre: 'N',
  categoria: 'C',
  definicion: 'D',
  ejemplo: 'E',
  fuenteUrl: null,
  estado: 'BORRADOR',
  version: 3,
  tieneCambiosSinPublicar: true,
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
const body = { nombre: 'N', categoria: 'C', definicion: 'D', ejemplo: 'E' };
const reason = { motivo: 'Motivo suficiente' };

describe('/admin/terms (HTTP con guardas reales, servicio simulado)', () => {
  let app: INestApplication;
  const svc = {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    patch: vi.fn(),
    publish: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    remove: vi.fn(),
  };
  const verify = vi.fn();
  const check = vi.fn();
  const saved = (status = 200, replayed = false, t: unknown = term) => ({
    kind: 'saved',
    status,
    term: t,
    replayed,
  });

  beforeEach(async () => {
    for (const fn of Object.values(svc)) fn.mockReset();
    svc.list.mockResolvedValue({
      kind: 'ok',
      value: { items: [term], nextCursor: null },
    });
    svc.get.mockResolvedValue({ kind: 'ok', value: term });
    for (const op of [
      'create',
      'patch',
      'publish',
      'disable',
      'enable',
    ] as const)
      svc[op].mockResolvedValue(saved(op === 'create' ? 201 : 200));
    svc.remove.mockResolvedValue(saved(204, false, null));
    check.mockReset().mockResolvedValue({ allowed: true });
    verify.mockReset().mockResolvedValue(verified(['ADMIN_MANAGE']));
    const module = await Test.createTestingModule({
      controllers: [AdminTermHttpController],
      providers: [
        { provide: AdminTermService, useValue: svc },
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
    opts: { key?: string | null; match?: string | null; body?: unknown } = {},
  ) => {
    let r = auth(http()[method](`/api/v1/admin/terms${path}`));
    if (opts.key !== null) r = r.set('Idempotency-Key', opts.key ?? KEY);
    if (opts.match !== null && opts.match !== undefined)
      r = r.set('If-Match', opts.match);
    return opts.body === undefined ? r : r.send(opts.body as object);
  };
  const common = (r: request.Response) => {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  };

  const writes = [
    ['POST crear', 'post', '', undefined, body, 'create', 'admin_term_create'],
    [
      'PATCH corregir',
      'patch',
      `/${TERM}`,
      '"v3"',
      { nombre: 'X' },
      'patch',
      'admin_term_patch',
    ],
    [
      'POST publicar',
      'post',
      `/${TERM}/publish`,
      '"v3"',
      reason,
      'publish',
      'admin_term_publish',
    ],
    [
      'POST deshabilitar',
      'post',
      `/${TERM}/disable`,
      '"v3"',
      reason,
      'disable',
      'admin_term_disable',
    ],
    [
      'POST habilitar',
      'post',
      `/${TERM}/enable`,
      '"v3"',
      reason,
      'enable',
      'admin_term_enable',
    ],
    [
      'DELETE eliminar',
      'delete',
      `/${TERM}`,
      '"v3"',
      undefined,
      'remove',
      'admin_term_delete',
    ],
  ] as const;

  it('lista: 200 con encabezados, parámetros declarados y sin ETag', async () => {
    const r = await auth(http().get('/api/v1/admin/terms?limit=5&q=pri'))
      .set('If-None-Match', '*')
      .expect(200);
    expect(r.body).toEqual({ items: [term], nextCursor: null });
    expect(r.headers['etag']).toBeUndefined();
    common(r);
    expect(svc.list).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ADMIN }),
      r.headers['x-request-id'],
      { limit: 5, cursor: undefined, q: 'pri' },
    );
  });

  it.each(['?x=1', '?q=a&q=b', '?q[a]=1', '?estado=BORRADOR'])(
    'lista %s: 400 sin consultar',
    async (query) => {
      const r = await auth(http().get(`/api/v1/admin/terms${query}`));
      expect(r.status).toBe(400);
      expect(svc.list).not.toHaveBeenCalled();
    },
  );
  it.each(['?limit=0', '?limit=101', '?q='])('lista %s: 422', async (query) => {
    expect((await auth(http().get(`/api/v1/admin/terms${query}`))).status).toBe(
      422,
    );
    expect(svc.list).not.toHaveBeenCalled();
  });
  it('cursor inválido: 400 INVALID_CURSOR', async () => {
    svc.list.mockResolvedValue({ kind: 'rejected', code: 'INVALID_CURSOR' });
    const r = await auth(http().get('/api/v1/admin/terms?cursor=zzz'));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('INVALID_CURSOR');
  });

  it('detalle: 200 con ETag fuerte de la versión, aun con If-None-Match', async () => {
    const r = await auth(http().get(`/api/v1/admin/terms/${TERM}`))
      .set('If-None-Match', '"v3"')
      .expect(200);
    expect(r.headers['etag']).toBe('"v3"');
    expect(r.body).toEqual(term);
    common(r);
  });
  it('detalle: id mal formado 400, ausente 404, parámetros 400', async () => {
    expect(
      (await auth(http().get('/api/v1/admin/terms/no-es-uuid'))).status,
    ).toBe(400);
    expect(
      (await auth(http().get(`/api/v1/admin/terms/${TERM}?x=1`))).status,
    ).toBe(400);
    svc.get.mockResolvedValue({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    const r = await auth(http().get(`/api/v1/admin/terms/${TERM}`));
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('RESOURCE_NOT_FOUND');
  });

  describe.each(writes)('%s', (_n, method, path, match, payload, op, limit) => {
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
      else expect(r.headers['etag']).toBe('"v3"');
      expect(svc[op]).toHaveBeenCalledTimes(1);
      expect(svc[op].mock.calls[0][1]).toMatchObject({
        key: KEY,
        requestId: r.headers['x-request-id'],
      });
    });
    it('repetición: Idempotency-Replayed true', async () => {
      svc[op].mockResolvedValue(
        saved(
          op === 'create' ? 201 : op === 'remove' ? 204 : 200,
          true,
          op === 'remove' ? null : term,
        ),
      );
      expect((await send()).headers['idempotency-replayed']).toBe('true');
    });
    it('sin Idempotency-Key o con una clave inválida: 400 sin escribir', async () => {
      expect((await send({ key: null })).status).toBe(400);
      expect((await send({ key: 'corta' })).status).toBe(400);
      expect(svc[op]).not.toHaveBeenCalled();
    });
    it('parámetros de consulta: 400 sin escribir', async () => {
      const r = await auth(http()[method](`/api/v1/admin/terms${path}?x=1`))
        .set('Idempotency-Key', KEY)
        .set('If-Match', match ?? '"v1"')
        .send((payload ?? undefined) as object);
      expect(r.status).toBe(400);
      expect(svc[op]).not.toHaveBeenCalled();
    });
    it('sin credencial: 401 con Bearer; sin ADMIN_MANAGE: 403; límite: 429 antes de autenticar', async () => {
      verify.mockResolvedValue({ ok: false });
      const unauthenticated = await send();
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.headers['www-authenticate']).toBe('Bearer');
      verify.mockResolvedValue(
        verified(['AUTH_ADMIN', 'ADMIN_AUDIT_READ', 'ADMIN_PRIVACY']),
      );
      const forbidden = await send();
      expect(forbidden.status).toBe(403);
      expect(forbidden.headers['www-authenticate']).toBeUndefined();
      verify.mockClear();
      check.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
      const limited = await send();
      expect(limited.status).toBe(429);
      expect(limited.headers['retry-after']).toBe('9');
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
      ['VERSION_CONFLICT', 412],
    ])('rechazo %s: %i y sin ETag', async (code, status) => {
      svc[op].mockResolvedValue({ kind: 'rejected', code });
      const r = await send();
      expect(r.status).toBe(status);
      expect(r.body.code).toBe(code);
      // Express may add its own weak validator to a problem body; never the recurso's.
      expect(r.headers['etag'] ?? '').not.toMatch(/^"v/);
      expect(r.headers['idempotency-replayed']).toBeUndefined();
      if (status === 401) expect(r.headers['www-authenticate']).toBe('Bearer');
      if (code === 'REQUEST_IN_PROGRESS')
        expect(r.headers['retry-after']).toBe('1');
    });
    if (op !== 'create') {
      it('If-Match ausente 428; débil, comodín, lista o mal formado 400', async () => {
        expect((await send({ match: null })).status).toBe(428);
        for (const bad of ['W/"v3"', '*', '"v3", "v4"', '"v0"', '"v03"', 'v3'])
          expect((await send({ match: bad })).status, bad).toBe(400);
        expect(svc[op]).not.toHaveBeenCalled();
      });
      it('id que no es UUID: 400', async () => {
        const r = await write(method, path.replace(TERM, 'no-es-uuid'), {
          match,
          body: payload,
        });
        expect(r.status).toBe(400);
        expect(svc[op]).not.toHaveBeenCalled();
      });
    }
    if (payload !== undefined) {
      it('cuerpo inválido 400 y regla rota 422, sin escribir', async () => {
        expect((await send({ body: { desconocido: 1 } })).status).toBe(400);
        const rule =
          op === 'create'
            ? { ...body, nombre: '' }
            : op === 'patch'
              ? { nombre: '' }
              : { motivo: 'corto' };
        expect((await send({ body: rule })).status).toBe(422);
        expect(svc[op]).not.toHaveBeenCalled();
      });
    } else {
      it('no admite cuerpo', async () => {
        const r = await auth(http().delete(`/api/v1/admin/terms/${TERM}`))
          .set('Idempotency-Key', KEY)
          .set('If-Match', '"v3"')
          .send({ a: 1 });
        expect(r.status).toBe(400);
        expect(svc.remove).not.toHaveBeenCalled();
      });
    }
  });

  it('el motivo recortado y la versión viajan al servicio', async () => {
    await write('post', `/${TERM}/publish`, {
      match: '"v12"',
      body: { motivo: '  Motivo suficiente ' },
    }).expect(200);
    expect(svc.publish.mock.calls[0][1]).toMatchObject({
      id: TERM,
      motivo: 'Motivo suficiente',
      expectedVersion: 12n,
    });
  });
  it('If-Match con un entero enorme se conserva como bigint', async () => {
    await write('patch', `/${TERM}`, {
      match: '"v99999999999999999999"',
      body: { nombre: 'X' },
    }).expect(200);
    expect(svc.patch.mock.calls[0][1].expectedVersion).toBe(
      99999999999999999999n,
    );
  });
  it('cada ruta usa su operación de límite', async () => {
    await auth(http().get('/api/v1/admin/terms'));
    await auth(http().get(`/api/v1/admin/terms/${TERM}`));
    expect(check.mock.calls.map((c) => c[1])).toEqual([
      'admin_term_list',
      'admin_term_detail',
    ]);
  });
});
