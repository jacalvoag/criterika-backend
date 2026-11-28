import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Mock } from 'vitest';
import {
  PlayerRefreshService,
  parsePlayerRefreshInput,
  type PlayerRefreshDependencies,
} from './player-refresh.js';

const tx = {} as PoolClient;
const at = new Date('2026-11-28T20:00:00.000Z');
const ID = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'r'.repeat(43);
const sha = (t: string) => createHash('sha256').update(t, 'ascii').digest();
const session = {
  id: SID,
  cuentaId: ID,
  rol: 'JUGADOR' as const,
  creadaEn: new Date('2026-11-01T00:00:00Z'),
  expiraEn: new Date('2026-12-01T00:00:00Z'),
  identidadConfirmadaEn: null,
};

type Mocks = {
  [K in keyof PlayerRefreshDependencies]: Record<
    keyof PlayerRefreshDependencies[K],
    Mock
  >;
};
function build() {
  const deps = {
    sessions: {
      findRefreshCandidate: vi
        .fn()
        .mockResolvedValue({ id: SID, cuentaId: ID, coincidencia: 'ACTUAL' }),
      findActive: vi.fn().mockResolvedValue(session),
      rotateRefresh: vi.fn().mockResolvedValue(true),
      revokeOwned: vi.fn().mockResolvedValue(true),
    },
    access: {
      issueAccess: vi
        .fn()
        .mockReturnValue({ accessToken: 'a'.repeat(40), accessExpiresIn: 900 }),
    },
    view: {
      prepare: vi.fn().mockResolvedValue({ ok: true, view: { marca: 1 } }),
      compose: vi.fn().mockReturnValue({ compuesto: true }),
    },
  } as unknown as Mocks;
  return {
    deps,
    service: new PlayerRefreshService(
      deps as unknown as PlayerRefreshDependencies,
    ),
  };
}

describe('parsePlayerRefreshInput', () => {
  it('acepta un token opaco URL-safe de 32 a 4096 caracteres', () => {
    expect(parsePlayerRefreshInput({ refreshToken: TOKEN })).toEqual({
      ok: true,
      value: { refreshToken: TOKEN },
    });
    expect(parsePlayerRefreshInput({ refreshToken: 'x'.repeat(4096) }).ok).toBe(
      true,
    );
  });
  it.each([
    null,
    [],
    {},
    { refreshToken: 'x'.repeat(31) },
    { refreshToken: 'x'.repeat(4097) },
    { refreshToken: 'con espacios'.padEnd(40, 'x') },
    { refreshToken: TOKEN, extra: 1 },
    { refreshToken: 5 },
  ])('rechaza %j', (body) => {
    expect(parsePlayerRefreshInput(body)).toEqual({ ok: false });
  });
});

describe('PlayerRefreshService', () => {
  it('comprueba el vencimiento con el reloj posterior al bloqueo y no emite acceso vencido', async () => {
    const { deps, service } = build();
    let current = at;
    deps.sessions.rotateRefresh.mockImplementation(
      async (...args: unknown[]) => {
        current = session.expiraEn;
        expect((args[5] as () => Date)()).toEqual(current);
        return true;
      },
    );
    expect(await service.refresh(tx, TOKEN, at, () => current)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(deps.access.issueAccess).not.toHaveBeenCalled();
  });
  it('rota con el hash presentado, conserva el vencimiento y devuelve el nuevo token', async () => {
    const { deps, service } = build();
    const r = await service.refresh(tx, TOKEN, at);
    expect(r).toMatchObject({
      kind: 'success',
      accountId: ID,
      sessionId: SID,
      value: { compuesto: true },
    });
    const [, account, sessionId, expected, next] =
      deps.sessions.rotateRefresh.mock.calls[0];
    expect([account, sessionId]).toEqual([ID, SID]);
    expect(expected).toEqual(sha(TOKEN));
    expect(next).not.toEqual(expected);
    const composed = deps.view.compose.mock.calls[0][1];
    expect(
      createHash('sha256').update(composed.refreshToken, 'ascii').digest(),
    ).toEqual(next);
    expect(composed.sessionExpiresAt).toEqual(session.expiraEn);
    expect(deps.access.issueAccess).toHaveBeenCalledWith(
      ID,
      SID,
      at,
      session.expiraEn,
    );
    expect(deps.sessions.revokeOwned).not.toHaveBeenCalled();
  });

  it('un token desconocido no consulta la sesión ni revoca', async () => {
    const { deps, service } = build();
    deps.sessions.findRefreshCandidate.mockResolvedValue(null);
    expect(await service.refresh(tx, TOKEN, at)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(deps.sessions.findActive).not.toHaveBeenCalled();
    expect(deps.sessions.revokeOwned).not.toHaveBeenCalled();
  });

  it('una sesión inactiva o no jugadora es igual a un token desconocido y no se revoca', async () => {
    const { deps, service } = build();
    deps.sessions.findActive.mockResolvedValue(null);
    deps.sessions.findRefreshCandidate.mockResolvedValue({
      id: SID,
      cuentaId: ID,
      coincidencia: 'ANTERIOR',
    });
    expect(await service.refresh(tx, TOKEN, at)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(deps.sessions.findActive).toHaveBeenCalledWith(
      tx,
      ID,
      SID,
      'JUGADOR',
      at,
    );
    expect(deps.sessions.revokeOwned).not.toHaveBeenCalled();
  });

  it('el token anterior revoca la sesión y no rota', async () => {
    const { deps, service } = build();
    deps.sessions.findRefreshCandidate.mockResolvedValue({
      id: SID,
      cuentaId: ID,
      coincidencia: 'ANTERIOR',
    });
    expect(await service.refresh(tx, TOKEN, at)).toEqual({
      kind: 'rejected',
      code: 'REFRESH_REUSED',
    });
    expect(deps.sessions.revokeOwned).toHaveBeenCalledWith(
      tx,
      ID,
      SID,
      expect.any(Function),
    );
    expect(deps.sessions.rotateRefresh).not.toHaveBeenCalled();
    expect(deps.access.issueAccess).not.toHaveBeenCalled();
  });

  it('si pierde la rotación, reclasifica con el estado actual', async () => {
    const lost = build();
    lost.deps.sessions.rotateRefresh.mockResolvedValue(false);
    lost.deps.sessions.findRefreshCandidate
      .mockResolvedValueOnce({ id: SID, cuentaId: ID, coincidencia: 'ACTUAL' })
      .mockResolvedValueOnce({
        id: SID,
        cuentaId: ID,
        coincidencia: 'ANTERIOR',
      });
    expect(await lost.service.refresh(tx, TOKEN, at)).toEqual({
      kind: 'rejected',
      code: 'REFRESH_REUSED',
    });
    expect(lost.deps.sessions.revokeOwned).toHaveBeenCalledTimes(1);

    const gone = build();
    gone.deps.sessions.rotateRefresh.mockResolvedValue(false);
    gone.deps.sessions.findRefreshCandidate
      .mockResolvedValueOnce({ id: SID, cuentaId: ID, coincidencia: 'ACTUAL' })
      .mockResolvedValueOnce({ id: SID, cuentaId: ID, coincidencia: 'ACTUAL' });
    expect(await gone.service.refresh(tx, TOKEN, at)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(gone.deps.sessions.revokeOwned).not.toHaveBeenCalled();
  });

  it('no rota cuando queda menos de un segundo de sesión', async () => {
    const { deps, service } = build();
    deps.sessions.findActive.mockResolvedValue({
      ...session,
      expiraEn: new Date(at.getTime() + 900),
    });
    expect(await service.refresh(tx, TOKEN, at)).toMatchObject({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(deps.sessions.rotateRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ['ACCOUNT_UNAVAILABLE', 'AUTHENTICATION_REQUIRED'],
    ['LEGAL_CONFIGURATION_MISSING', 'LEGAL_CONFIGURATION_MISSING'],
  ])('si la proyección falla (%s) no rota el token', async (reason, code) => {
    const { deps, service } = build();
    deps.view.prepare.mockResolvedValue({ ok: false, reason });
    expect(await service.refresh(tx, TOKEN, at)).toEqual({
      kind: 'rejected',
      code,
    });
    expect(deps.sessions.rotateRefresh).not.toHaveBeenCalled();
  });
});
