import type { PoolClient } from 'pg';
import type { VerifiedAdmin } from './admin-session-verifier.js';
import {
  AdminWriteExecutor,
  AdminWriteRejection,
  type AdminWriteOperation,
} from './admin-write-executor.js';

const admin: VerifiedAdmin = {
  accountId: 'acc',
  sessionId: 'ses',
  actor: { tipo: 'ADMINISTRADOR', actorId: 'acc' },
  identityConfirmedAt: null,
  permissions: ['ADMIN_MANAGE'],
};

type Claim =
  | { kind: 'NEW'; id: string }
  | { kind: 'REPLAY'; codigoHttp: number; respuesta: unknown }
  | { kind: 'MISMATCH' | 'IN_PROGRESS' | 'EXPIRED' };

function build(
  options: {
    claim?: Claim;
    /** Successive answers of the session check; false revokes. */
    active?: boolean[];
    enabled?: boolean;
  } = {},
) {
  const log: string[] = [];
  const contexts: unknown[] = [];
  const tx = {
    query: vi.fn(async () => {
      log.push('account-lock');
      return { rowCount: options.enabled === false ? 0 : 1, rows: [] };
    }),
  } as unknown as PoolClient;
  const runner = {
    run: vi.fn(async (context: unknown, work: (tx: PoolClient) => unknown) => {
      contexts.push(context);
      log.push('begin');
      return work(tx);
    }),
  };
  const answers = [...(options.active ?? [])];
  const findActive = vi.fn(async () => {
    log.push('check-session');
    return answers.shift() === false ? null : ({ id: 'ses' } as never);
  });
  const sessions = {
    findActive,
    lockForRead: vi.fn(async () => {
      log.push('session-lock');
    }),
  };
  const idempotency = {
    claim: vi.fn(async () => {
      log.push('claim');
      return (options.claim ?? { kind: 'NEW', id: 'k1' }) as never;
    }),
    confirm: vi.fn(async () => {
      log.push('confirm');
    }),
  };
  let tick = 0;
  const clock = vi.fn(() => new Date(Date.UTC(2026, 10, 29, 12, 0, tick++)));
  const executor = new AdminWriteExecutor({
    runner: runner as never,
    sessions,
    idempotency,
    clock,
  });
  const persist = vi.fn(async () => {
    log.push('persist');
    return { status: 201, body: { ok: true } };
  });
  const op = (
    extra: Partial<AdminWriteOperation> = {},
  ): AdminWriteOperation => ({
    method: 'POST',
    route: '/api/v1/admin/x',
    key: 'key',
    requestId: 'req',
    fingerprint: { a: 1 },
    persist,
    ...extra,
  });
  return { executor, op, persist, log, contexts, idempotency, sessions, clock };
}

describe('AdminWriteExecutor', () => {
  it('bloquea cuenta y sesión, reclama la clave, revalida, persiste, revalida y confirma', async () => {
    const { executor, op, log, contexts, idempotency } = build();
    expect(await executor.execute(admin, op())).toEqual({
      kind: 'done',
      status: 201,
      body: { ok: true },
      replayed: false,
    });
    expect(log).toEqual([
      'begin',
      'account-lock',
      'check-session',
      'session-lock',
      'check-session',
      'claim',
      'account-lock',
      'check-session',
      'persist',
      'account-lock',
      'check-session',
      'confirm',
    ]);
    expect(contexts).toEqual([
      { tipo: 'ADMINISTRADOR', actorId: 'acc', requestId: 'req' },
    ]);
    expect(idempotency.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'k1',
      201,
      { ok: true },
    );
  });

  it('el motivo solo viaja en el contexto cuando la operación lo declara', async () => {
    const { executor, op, contexts } = build();
    await executor.execute(admin, op({ motivo: 'Motivo suficiente' }));
    expect(contexts[0]).toMatchObject({ motivo: 'Motivo suficiente' });
  });

  it('cada revalidación usa un instante nuevo', async () => {
    const { executor, op, clock } = build();
    await executor.execute(admin, op());
    const instants = clock.mock.results.map((r) => r.value.getTime());
    expect(new Set(instants).size).toBe(instants.length);
  });

  it('una repetición devuelve el estado y cuerpo guardados sin persistir', async () => {
    const { executor, op, persist, idempotency } = build({
      claim: { kind: 'REPLAY', codigoHttp: 200, respuesta: { viejo: true } },
    });
    expect(await executor.execute(admin, op())).toEqual({
      kind: 'done',
      status: 200,
      body: { viejo: true },
      replayed: true,
    });
    expect(persist).not.toHaveBeenCalled();
    expect(idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ] as const)('clave %s: %s sin persistir', async (kind, code) => {
    const { executor, op, persist, idempotency } = build({ claim: { kind } });
    expect(await executor.execute(admin, op())).toEqual({
      kind: 'rejected',
      code,
    });
    expect(persist).not.toHaveBeenCalled();
    expect(idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['cuenta no habilitada', { enabled: false }],
    ['sesión vencida al inicio', { active: [false] }],
    ['sesión vencida durante el bloqueo de sesión', { active: [true, false] }],
    ['sesión vencida tras reclamar la clave', { active: [true, true, false] }],
  ])('%s: 401 sin persistir ni confirmar', async (_name, options) => {
    const { executor, op, persist, idempotency } = build(options);
    expect(await executor.execute(admin, op())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(persist).not.toHaveBeenCalled();
    expect(idempotency.confirm).not.toHaveBeenCalled();
  });

  it('sesión vencida mientras persist esperaba: 401 y no se confirma la clave', async () => {
    const { executor, op, idempotency } = build({
      active: [true, true, true, false],
    });
    expect(await executor.execute(admin, op())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(idempotency.confirm).not.toHaveBeenCalled();
  });

  describe('política de identidad reciente', () => {
    const rejected = {
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    } as const;

    it('una operación nueva se comprueba tras reclamar la clave y otra vez antes de confirmar', async () => {
      const { executor, op, persist, idempotency, log } = build();
      const recentIdentity = vi.fn(async () => {
        log.push('recent');
        return true;
      });
      const result = await executor.execute(admin, op({ recentIdentity }));
      expect(result).toMatchObject({ kind: 'done', replayed: false });
      expect(recentIdentity).toHaveBeenCalledTimes(2);
      expect(log.indexOf('recent')).toBeGreaterThan(log.indexOf('claim'));
      expect(log.lastIndexOf('recent')).toBeGreaterThan(log.indexOf('persist'));
      expect(log.lastIndexOf('recent')).toBeLessThan(log.indexOf('confirm'));
      expect(persist).toHaveBeenCalledTimes(1);
      expect(idempotency.confirm).toHaveBeenCalledTimes(1);
    });

    it('una repetición también se comprueba y, vencida, no devuelve la respuesta guardada', async () => {
      const { executor, op, persist } = build({
        claim: { kind: 'REPLAY', codigoHttp: 200, respuesta: { secreto: 1 } },
      });
      expect(
        await executor.execute(
          admin,
          op({ recentIdentity: async () => false }),
        ),
      ).toEqual(rejected);
      expect(persist).not.toHaveBeenCalled();
      const vigente = build({
        claim: { kind: 'REPLAY', codigoHttp: 200, respuesta: { viejo: true } },
      });
      expect(
        await vigente.executor.execute(
          admin,
          vigente.op({ recentIdentity: async () => true }),
        ),
      ).toMatchObject({ kind: 'done', body: { viejo: true }, replayed: true });
    });

    it('vencida durante persist: rechaza sin confirmar la clave', async () => {
      const { executor, op, persist, idempotency } = build();
      const answers = [true, false];
      const result = await executor.execute(
        admin,
        op({ recentIdentity: async () => answers.shift() ?? false }),
      );
      expect(result).toEqual(rejected);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(idempotency.confirm).not.toHaveBeenCalled();
    });

    it('sin política declarada el contrato ordinario no cambia', async () => {
      const { executor, op } = build();
      expect(await executor.execute(admin, op())).toMatchObject({
        kind: 'done',
      });
    });

    it('la sesión administrativa se sigue exigiendo además de la identidad reciente', async () => {
      const { executor, op, persist } = build({ active: [true, true, false] });
      const recentIdentity = vi.fn(async () => true);
      expect(await executor.execute(admin, op({ recentIdentity }))).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      expect(persist).not.toHaveBeenCalled();
    });
  });

  it('un rechazo de persist se devuelve como tal y no confirma la clave', async () => {
    const { executor, op, idempotency } = build();
    const result = await executor.execute(
      admin,
      op({
        persist: async () => {
          throw new AdminWriteRejection('VERSION_CONFLICT');
        },
      }),
    );
    expect(result).toEqual({ kind: 'rejected', code: 'VERSION_CONFLICT' });
    expect(idempotency.confirm).not.toHaveBeenCalled();
  });

  it('otros errores se propagan para revertir la transacción', async () => {
    const { executor, op } = build();
    await expect(
      executor.execute(
        admin,
        op({
          persist: async () => {
            throw new Error('boom');
          },
        }),
      ),
    ).rejects.toThrow('boom');
  });
});
