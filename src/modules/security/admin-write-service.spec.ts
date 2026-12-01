import type { VerifiedAdmin } from './admin-session-verifier.js';
import { AdminWriteRejection } from './admin-write-executor.js';
import { runAdminWrite, type WriteOutcome } from './admin-write-service.js';

const admin = { accountId: 'a', sessionId: 's' } as VerifiedAdmin;

function run(
  outcome: WriteOutcome<{ x: number }>,
  executed?: { status: number; body: unknown },
) {
  const execute = vi.fn(
    async (
      _a: unknown,
      op: {
        persist: (
          tx: never,
          c: () => Date,
        ) => Promise<{ status: number; body: unknown }>;
      },
    ) => {
      try {
        const done =
          executed ?? (await op.persist({} as never, () => new Date()));
        return { kind: 'done' as const, ...done, replayed: false };
      } catch (error) {
        if (error instanceof AdminWriteRejection)
          return {
            kind: 'rejected' as const,
            code: error.code,
            ...(error.errors ? { errors: error.errors } : {}),
          };
        throw error;
      }
    },
  );
  return runAdminWrite<{ x: number }, { x: number }>(
    { execute } as never,
    admin,
    {
      method: 'POST',
      route: '/r',
      key: 'k',
      requestId: 'q',
      fingerprint: {},
      status: 201,
      run: async () => outcome,
      project: (v) => v,
    },
  );
}

describe('runAdminWrite', () => {
  it('saved se confirma con su proyección y el estado de la operación', async () => {
    expect(await run({ kind: 'saved', value: { x: 1 } })).toEqual({
      kind: 'saved',
      status: 201,
      body: { x: 1 },
      replayed: false,
    });
  });
  it('un saved que fija su propio estado lo confirma en lugar del declarado', async () => {
    expect(await run({ kind: 'saved', value: { x: 1 }, status: 200 })).toEqual({
      kind: 'saved',
      status: 200,
      body: { x: 1 },
      replayed: false,
    });
  });
  it('deleted confirma 204 sin cuerpo', async () => {
    expect(await run({ kind: 'deleted' })).toEqual({
      kind: 'saved',
      status: 204,
      body: null,
      replayed: false,
    });
  });
  it.each([
    [{ kind: 'not_found' }, 'RESOURCE_NOT_FOUND'],
    [{ kind: 'version_conflict' }, 'VERSION_CONFLICT'],
    [{ kind: 'state_conflict' }, 'STATE_CONFLICT'],
    [{ kind: 'in_use' }, 'STATE_CONFLICT'],
    [{ kind: 'structure_locked' }, 'STRUCTURE_LOCKED'],
    [{ kind: 'invalid' }, 'VALIDATION_FAILED'],
  ] as const)('%j se rechaza como %s', async (outcome, code) => {
    expect(await run(outcome)).toEqual({ kind: 'rejected', code });
  });
  it('los errores de validación viajan con el rechazo', async () => {
    const errors = [{ path: 'p', code: 'C', message: 'm' }];
    expect(await run({ kind: 'invalid', errors })).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
      errors,
    });
  });
  it('una repetición con estado 204 no devuelve cuerpo', async () => {
    expect(
      await run({ kind: 'deleted' }, { status: 204, body: null }),
    ).toMatchObject({ status: 204, body: null });
  });
});
