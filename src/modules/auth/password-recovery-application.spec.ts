import type { PoolClient } from 'pg';
import { PasswordRecoveryApplication } from './password-recovery-application.js';

const KEY = '88888888-8888-4888-8888-888888888888';
const tx = {} as PoolClient;

function build(resetResult = true) {
  const request = vi.fn(async () => undefined);
  const reset = vi.fn(async () => resetResult);
  const hash = vi.fn(async () => '$argon2id$hash');
  const fingerprint = vi.fn(() => Buffer.alloc(32, 1));
  const execute = vi.fn(
    async (
      _i: unknown,
      _f: unknown,
      work: (
        t: PoolClient,
        c: () => Date,
      ) => Promise<{ status: number; body: unknown }>,
    ) => ({
      kind: 'EXECUTED' as const,
      ...(await work(tx, () => new Date('2026-11-28T12:00:00Z'))),
    }),
  );
  const app = new PasswordRecoveryApplication({
    recovery: { request, reset },
    passwords: { hash },
    idempotency: { fingerprint },
    unitOfWork: { execute } as never,
  });
  return { app, request, reset, hash, fingerprint, execute };
}

describe('PasswordRecoveryApplication.request', () => {
  it('202 con el mismo acuse exista o no la cuenta', async () => {
    const { app, request } = build();
    const r = await app.request({ correo: 'a@example.invalid' }, KEY);
    expect(r).toMatchObject({
      status: 202,
      body: {
        mensaje:
          'Si corresponde, recibirás instrucciones en el correo indicado.',
      },
      replayed: false,
    });
    expect(request).toHaveBeenCalledWith(
      tx,
      'a@example.invalid',
      expect.any(Function),
    );
  });
  it.each([
    [{ correo: 'sin-arroba' }, KEY, 422],
    [{ correo: 'a@example.invalid' }, undefined, 400],
    [{ correo: 'a@example.invalid' }, 'no-uuid', 400],
  ])(
    'entrada inválida %j -> %i sin tocar la base',
    async (body, key, status) => {
      const { app, execute } = build();
      expect((await app.request(body, key)).status).toBe(status);
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it('la huella enlaza el correo normalizado', async () => {
    const { app, fingerprint } = build();
    await app.request({ correo: ' A@Example.INVALID ' }, KEY);
    expect(fingerprint).toHaveBeenCalledWith(
      { key: KEY, route: '/api/v1/auth/password-reset-requests' },
      { correo: 'a@example.invalid' },
    );
  });
});

describe('PasswordRecoveryApplication.reset', () => {
  const body = {
    correo: ' Persona@Example.INVALID ',
    codigo: '004217',
    nuevaContrasena: 'Nueva-segura-2026',
  };
  it('204 cuando el código se consume y la contraseña se deriva antes de la transacción', async () => {
    const { app, hash, reset } = build();
    const r = await app.reset(body, KEY);
    expect(r).toMatchObject({ status: 204, replayed: false });
    expect(hash).toHaveBeenCalledWith('Nueva-segura-2026');
    expect(reset).toHaveBeenCalledWith(
      tx,
      'persona@example.invalid',
      '004217',
      '$argon2id$hash',
      expect.any(Function),
    );
  });
  it('código inválido, vencido, agotado o usado: 401 CODE_INVALID genérico', async () => {
    const { app } = build(false);
    expect(await app.reset(body, KEY)).toMatchObject({
      status: 401,
      body: { code: 'CODE_INVALID' },
    });
  });
  it('la huella enlaza correo, código y contraseña en claro fuera del HMAC', async () => {
    const { app, fingerprint } = build();
    await app.reset(body, KEY);
    expect(fingerprint).toHaveBeenCalledWith(
      { key: KEY, route: '/api/v1/auth/password-resets' },
      {
        correo: 'persona@example.invalid',
        codigo: '004217',
        nuevaContrasena: body.nuevaContrasena,
      },
    );
  });
  it.each([
    [{ ...body, nuevaContrasena: 'corta' }, KEY, 422],
    [{ ...body, codigo: '12345' }, KEY, 422],
    [body, undefined, 400],
  ])(
    'entrada inválida -> %i sin derivar la contraseña',
    async (input, key, status) => {
      const { app, hash } = build();
      expect((await app.reset(input, key)).status).toBe(status);
      expect(hash).not.toHaveBeenCalled();
    },
  );
});
