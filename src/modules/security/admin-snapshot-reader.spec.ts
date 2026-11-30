import type { PoolClient } from 'pg';
import { AdminSnapshotReader } from './admin-snapshot-reader.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';

const admin: VerifiedAdmin = {
  accountId: 'acc',
  sessionId: 'ses',
  actor: { tipo: 'ADMINISTRADOR', actorId: 'acc' },
  identityConfirmedAt: null,
  permissions: ['AUTH_ADMIN'],
};

function build(options: { enabled?: boolean; active?: boolean[] } = {}) {
  const log: string[] = [];
  const query = vi.fn(async () => {
    log.push('account-lock');
    return { rowCount: options.enabled === false ? 0 : 1, rows: [] };
  });
  const tx = { query } as unknown as PoolClient;
  const contexts: unknown[] = [];
  const runSnapshot = vi.fn(
    async (context: unknown, work: (tx: PoolClient) => Promise<unknown>) => {
      contexts.push(context);
      log.push('begin');
      return work(tx);
    },
  );
  const answers = [...(options.active ?? [true, true])];
  const findActive = vi.fn(async () => {
    log.push('check-session');
    return answers.shift() === false ? null : ({ id: 'ses' } as never);
  });
  const lockForRead = vi.fn(async () => {
    log.push('session-lock');
  });
  let tick = 0;
  const clock = vi.fn(() => {
    log.push('clock');
    return new Date(Date.UTC(2026, 10, 29, 12, 0, tick++));
  });
  const reader = new AdminSnapshotReader({
    runner: { runSnapshot: runSnapshot as never },
    sessions: { findActive, lockForRead },
    clock,
  });
  return { reader, log, runSnapshot, contexts, findActive, lockForRead, clock };
}

describe('AdminSnapshotReader', () => {
  it('bloquea cuenta y sesión, revalida con relojes nuevos y solo entonces lee', async () => {
    const { reader, log, contexts } = build();
    const work = vi.fn(async (_tx: PoolClient, at: Date) => at.toISOString());
    const result = await reader.read(admin, 'req', async (tx, at) => {
      log.push('work');
      return work(tx, at);
    });
    expect(log).toEqual([
      'begin',
      'account-lock',
      'clock',
      'check-session',
      'session-lock',
      'clock',
      'check-session',
      'clock',
      'work',
    ]);
    expect(result).toEqual({
      authorized: true,
      value: '2026-11-29T12:00:02.000Z',
    });
    expect(contexts).toEqual([
      { tipo: 'ADMINISTRADOR', actorId: 'acc', requestId: 'req' },
    ]);
  });

  it('el instante entregado es posterior a ambas esperas, no el previo', async () => {
    const { reader, clock } = build();
    const seen: Date[] = [];
    await reader.read(admin, 'req', async (_tx, at) => {
      seen.push(at);
    });
    expect(clock).toHaveBeenCalledTimes(3);
    expect(seen[0].getTime()).toBe(clock.mock.results[2].value.getTime());
  });

  it.each([
    ['cuenta no habilitada', { enabled: false }, 0],
    ['sesión vencida en la primera comprobación', { active: [false] }, 0],
    [
      'sesión vencida durante el bloqueo de sesión',
      { active: [true, false] },
      0,
    ],
  ])('%s: no lee nada', async (_name, options, _expected) => {
    const { reader } = build(options);
    const work = vi.fn();
    expect(await reader.read(admin, 'req', work)).toEqual({
      authorized: false,
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('reintenta una sola vez ante 40001 en una transacción nueva', async () => {
    const { reader, runSnapshot } = build();
    let calls = 0;
    const result = await reader.read(admin, 'req', async () => {
      if (calls++ === 0) throw Object.assign(new Error('x'), { code: '40001' });
      return 'ok';
    });
    expect(result).toEqual({ authorized: true, value: 'ok' });
    expect(runSnapshot).toHaveBeenCalledTimes(2);
  });

  it('un segundo 40001 se propaga sin más reintentos', async () => {
    const { reader, runSnapshot } = build();
    await expect(
      reader.read(admin, 'req', async () => {
        throw Object.assign(new Error('x'), { code: '40001' });
      }),
    ).rejects.toMatchObject({ code: '40001' });
    expect(runSnapshot).toHaveBeenCalledTimes(2);
  });

  it('otros errores no se reintentan', async () => {
    const { reader, runSnapshot } = build();
    await expect(
      reader.read(admin, 'req', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(runSnapshot).toHaveBeenCalledTimes(1);
  });
});
