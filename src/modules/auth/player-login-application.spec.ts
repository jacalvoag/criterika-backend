import { PlayerLoginApplication } from './player-login-application.js';

const KEY = '33333333-3333-4333-8333-333333333333';
const body = { correo: 'Ana@Example.test', contrasena: 'Ejemplo-seguro-2026' };

function build(outcome: unknown, unit?: (...args: any[]) => Promise<unknown>) {
  const login = { login: vi.fn().mockResolvedValue(outcome) };
  const idempotency = {
    fingerprint: vi.fn().mockReturnValue(Buffer.alloc(32)),
  };
  const unitOfWork = {
    execute: vi.fn(
      unit ??
        (async (_i, _f, work) => ({
          kind: 'EXECUTED',
          ...(await work({}, () => new Date('2026-11-28T20:00:00Z'))),
        })),
    ),
  };
  return {
    login,
    idempotency,
    unitOfWork,
    app: new PlayerLoginApplication({
      login,
      idempotency,
      unitOfWork,
    } as never),
  };
}

describe('PlayerLoginApplication', () => {
  it('une la sesión emitida a la respuesta 200', async () => {
    const value = { sessionId: 's', usuario: { id: 'a' } };
    const { app, login, unitOfWork } = build({
      kind: 'success',
      value,
      accountId: 'a',
      sessionId: 's',
    });
    const r = await app.login(body, KEY, 'req');
    expect(r).toEqual({ status: 200, body: value, replayed: false });
    expect(login.login).toHaveBeenCalledWith(
      {},
      { email: 'ana@example.test', password: body.contrasena },
      new Date('2026-11-28T20:00:00Z'),
      expect.any(Function),
    );
    const work = unitOfWork.execute.mock.calls[0];
    expect(work[0]).toEqual({ key: KEY, route: '/api/v1/auth/sessions' });
    expect(work[4]).toBe('req');
  });

  it('la huella cubre ruta, correo normalizado y contraseña', async () => {
    const { app, idempotency } = build({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    await app.login(body, KEY);
    expect(idempotency.fingerprint).toHaveBeenCalledWith(
      { key: KEY, route: '/api/v1/auth/sessions' },
      { correo: 'ana@example.test', contrasena: body.contrasena },
    );
  });

  it.each([
    ['INVALID_CREDENTIALS', 401],
    ['LEGAL_CONFIGURATION_MISSING', 503],
  ])('traduce %s a %i sin vincular sesión', async (code, status) => {
    const { app } = build({ kind: 'rejected', code });
    expect(await app.login(body, KEY)).toEqual({
      status,
      body: { code },
      replayed: false,
    });
  });

  it('valida clave y cuerpo antes de abrir la transacción', async () => {
    const { app, unitOfWork } = build(null);
    expect(await app.login(body, undefined)).toMatchObject({ status: 400 });
    expect(await app.login(body, 'x')).toMatchObject({ status: 400 });
    expect(await app.login({ correo: 'x' }, KEY)).toMatchObject({
      status: 422,
    });
    expect(unitOfWork.execute).not.toHaveBeenCalled();
  });

  it('marca las repeticiones y traduce los resultados de la idempotencia', async () => {
    const replay = build(null, async () => ({
      kind: 'REPLAY',
      status: 200,
      body: { ok: true },
    }));
    expect(await replay.app.login(body, KEY)).toEqual({
      status: 200,
      body: { ok: true },
      replayed: true,
    });
    for (const [kind, status, code] of [
      ['MISMATCH', 409, 'IDEMPOTENCY_KEY_REUSED'],
      ['IN_PROGRESS', 409, 'REQUEST_IN_PROGRESS'],
      ['EXPIRED', 409, 'STATE_CONFLICT'],
      ['REPLAY_DENIED', 403, 'OPERATION_FORBIDDEN'],
    ] as const) {
      const { app } = build(null, async () => ({ kind }));
      expect(await app.login(body, KEY)).toEqual({
        status,
        body: { code },
        replayed: false,
      });
    }
  });
});
