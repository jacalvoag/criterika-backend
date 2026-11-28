import { PlayerRefreshApplication } from './player-refresh-application.js';

const KEY = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'r'.repeat(43);

function build(outcome: unknown, unit?: (...a: any[]) => Promise<unknown>) {
  const refresh = { refresh: vi.fn().mockResolvedValue(outcome) };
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
    refresh,
    idempotency,
    unitOfWork,
    app: new PlayerRefreshApplication({
      refresh,
      idempotency,
      unitOfWork,
    } as never),
  };
}

describe('PlayerRefreshApplication', () => {
  it('une la sesión renovada a la respuesta y huella el token sin guardarlo', async () => {
    const value = { sessionId: 's', usuario: { id: 'a' } };
    const { app, idempotency, unitOfWork, refresh } = build({
      kind: 'success',
      value,
      accountId: 'a',
      sessionId: 's',
    });
    expect(await app.refresh({ refreshToken: TOKEN }, KEY, 'req')).toEqual({
      status: 200,
      body: value,
      replayed: false,
    });
    expect(idempotency.fingerprint).toHaveBeenCalledWith(
      { key: KEY, route: '/api/v1/auth/refresh' },
      { refreshToken: TOKEN },
    );
    expect(refresh.refresh).toHaveBeenCalledWith(
      {},
      TOKEN,
      new Date('2026-11-28T20:00:00Z'),
      expect.any(Function),
    );
    expect(unitOfWork.execute.mock.calls[0][4]).toBe('req');
  });

  it.each([
    ['AUTHENTICATION_REQUIRED', 401],
    ['REFRESH_REUSED', 401],
    ['LEGAL_CONFIGURATION_MISSING', 503],
  ])(
    'traduce %s a %i; la revocación se confirma con la respuesta',
    async (code, status) => {
      const { app } = build({ kind: 'rejected', code });
      expect(await app.refresh({ refreshToken: TOKEN }, KEY)).toEqual({
        status,
        body: { code },
        replayed: false,
      });
    },
  );

  it('valida clave y cuerpo antes de abrir la transacción', async () => {
    const { app, unitOfWork } = build(null);
    expect(await app.refresh({ refreshToken: TOKEN }, undefined)).toMatchObject(
      { status: 400 },
    );
    expect(await app.refresh({ refreshToken: TOKEN }, 'x')).toMatchObject({
      status: 400,
    });
    expect(await app.refresh({ refreshToken: 'corto' }, KEY)).toMatchObject({
      status: 422,
    });
    expect(unitOfWork.execute).not.toHaveBeenCalled();
  });

  it('traduce los resultados de la idempotencia', async () => {
    const replay = build(null, async () => ({
      kind: 'REPLAY',
      status: 200,
      body: { ok: true },
    }));
    expect(await replay.app.refresh({ refreshToken: TOKEN }, KEY)).toEqual({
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
      expect(await app.refresh({ refreshToken: TOKEN }, KEY)).toEqual({
        status,
        body: { code },
        replayed: false,
      });
    }
  });
});
