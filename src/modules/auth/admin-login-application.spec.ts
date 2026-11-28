import type { PoolClient } from 'pg';
import { AdminLoginApplication } from './admin-login-application.js';

const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const tx = {} as PoolClient;
const BODY = {
  correo: 'Admin1@Example.invalid',
  contrasena: 'Ejemplo-seguro-2026',
};
const creds = {
  accountId: 'acc',
  passwordHash: 'h',
  email: 'admin1@example.invalid',
};

function build(
  over: {
    credentials?: unknown;
    challenge?: unknown;
    resend?: unknown;
    verify?: unknown;
  } = {},
) {
  const verifyCredentials = vi.fn(async () =>
    over.credentials === undefined ? creds : over.credentials,
  );
  const createChallenge = vi.fn(
    async () => over.challenge ?? { kind: 'success', value: { id: ID } },
  );
  const resend = vi.fn(
    async () => over.resend ?? { kind: 'success', value: { id: ID } },
  );
  const verify = vi.fn(
    async () =>
      over.verify ?? {
        kind: 'success',
        accountId: 'acc',
        sessionId: 'sess',
        value: { sessionId: 'sess' },
      },
  );
  const fingerprint = vi.fn(() => Buffer.alloc(32, 1));
  const execute = vi.fn(
    async (
      _i: unknown,
      _f: unknown,
      work: (t: PoolClient, c: () => Date) => Promise<unknown>,
    ) => ({
      kind: 'EXECUTED' as const,
      ...((await work(tx, () => new Date('2026-11-28T12:00:00Z'))) as object),
    }),
  );
  const app = new AdminLoginApplication({
    login: { verifyCredentials, createChallenge, resend, verify } as never,
    idempotency: { fingerprint },
    unitOfWork: { execute } as never,
  });
  return {
    app,
    verifyCredentials,
    createChallenge,
    resend,
    verify,
    fingerprint,
    execute,
  };
}

describe('POST /admin/auth/challenges', () => {
  it('202 con el desafío y la huella con el correo normalizado', async () => {
    const { app, fingerprint, verifyCredentials } = build();
    const r = await app.createChallenge(BODY, KEY);
    expect(r).toMatchObject({ status: 202, body: { id: ID }, replayed: false });
    expect(verifyCredentials).toHaveBeenCalledWith(
      'admin1@example.invalid',
      'Ejemplo-seguro-2026',
    );
    expect(fingerprint).toHaveBeenCalledWith(
      { key: KEY, route: '/api/v1/admin/auth/challenges' },
      { correo: 'admin1@example.invalid', contrasena: 'Ejemplo-seguro-2026' },
    );
  });
  it('credenciales incorrectas: 401 genérico sin abrir transacción', async () => {
    const { app, execute } = build({ credentials: null });
    expect(await app.createChallenge(BODY, KEY)).toMatchObject({
      status: 401,
      body: { code: 'INVALID_CREDENTIALS' },
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it('rechazo del repositorio: el mismo 401', async () => {
    const { app } = build({
      challenge: { kind: 'rejected', code: 'INVALID_CREDENTIALS' },
    });
    expect(await app.createChallenge(BODY, KEY)).toMatchObject({ status: 401 });
  });
  it.each([
    [{ correo: 'x', contrasena: 'Ejemplo-seguro-2026' }, KEY, 422],
    [{ correo: 'a@example.invalid' }, KEY, 422],
    [BODY, undefined, 400],
    [BODY, 'no-uuid', 400],
  ])(
    'entrada inválida -> %i sin verificar contraseñas',
    async (body, key, status) => {
      const { app, verifyCredentials } = build();
      expect((await app.createChallenge(body, key)).status).toBe(status);
      expect(verifyCredentials).not.toHaveBeenCalled();
    },
  );
});

describe('POST /admin/auth/challenges/{id}/resend', () => {
  it('202 con el desafío', async () => {
    const { app, fingerprint } = build();
    expect(await app.resend(ID, KEY)).toMatchObject({
      status: 202,
      body: { id: ID },
    });
    expect(fingerprint).toHaveBeenCalledWith(
      { key: KEY, route: `/api/v1/admin/auth/challenges/${ID}/resend` },
      {},
    );
  });
  it.each([
    ['RESOURCE_NOT_FOUND', 404],
    ['STATE_CONFLICT', 409],
  ])('%s -> %i', async (code, status) => {
    const { app } = build({ resend: { kind: 'rejected', code } });
    expect(await app.resend(ID, KEY)).toMatchObject({ status, body: { code } });
  });
  it('identificador o clave inválidos: 400 sin tocar la base', async () => {
    const { app, execute } = build();
    expect((await app.resend('no-uuid', KEY)).status).toBe(400);
    expect((await app.resend(ID, undefined)).status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('POST /admin/auth/challenges/{id}/verify', () => {
  it('200 y vincula la respuesta a la cuenta y la sesión creada', async () => {
    const { app, execute } = build();
    expect(await app.verify(ID, { codigo: '123456' }, KEY)).toMatchObject({
      status: 200,
      replayed: false,
    });
    const stored = await (execute.mock.results[0].value as Promise<unknown>);
    expect(stored).toMatchObject({
      sessionBinding: { accountId: 'acc', sessionId: 'sess' },
    });
  });
  it('código inválido: 401 CODE_INVALID', async () => {
    const { app } = build({
      verify: { kind: 'rejected', code: 'CODE_INVALID' },
    });
    expect(await app.verify(ID, { codigo: '123456' }, KEY)).toMatchObject({
      status: 401,
      body: { code: 'CODE_INVALID' },
    });
  });
  it.each([
    [ID, { codigo: '12' }, KEY, 422],
    ['no-uuid', { codigo: '123456' }, KEY, 400],
    [ID, { codigo: '123456' }, undefined, 400],
  ])('entrada inválida -> %i', async (id, body, key, status) => {
    const { app, execute } = build();
    expect((await app.verify(id, body, key)).status).toBe(status);
    expect(execute).not.toHaveBeenCalled();
  });
});
