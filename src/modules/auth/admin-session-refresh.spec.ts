import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AdminSessionRefresh } from './admin-session-refresh.js';

const tx = {} as PoolClient;
const AT = new Date('2026-11-28T12:00:00Z');
const TOKEN = 'T'.repeat(43);
const hashOf = (t: string) => createHash('sha256').update(t, 'ascii').digest();
const session = (over: object = {}) => ({
  id: 'sess',
  cuentaId: 'acc',
  rol: 'ADMINISTRADOR' as const,
  creadaEn: new Date(AT.getTime() - 3600_000),
  expiraEn: new Date(AT.getTime() + 2 * 3600_000),
  identidadConfirmadaEn: null,
  ...over,
});

function build(
  over: {
    candidate?: unknown;
    active?: unknown;
    rotated?: boolean;
    again?: unknown;
    identity?: unknown;
  } = {},
) {
  const findRefreshCandidate = vi
    .fn()
    .mockResolvedValueOnce(
      over.candidate === undefined
        ? { id: 'sess', cuentaId: 'acc', coincidencia: 'ACTUAL' }
        : over.candidate,
    )
    .mockResolvedValue(over.again ?? null);
  const findActive = vi.fn(async () =>
    over.active === undefined ? session() : over.active,
  );
  const rotateRefresh = vi.fn(async () => over.rotated ?? true);
  const revokeOwned = vi.fn(async () => true);
  const findEnabled = vi.fn(async () =>
    over.identity === undefined
      ? { id: 'acc', nombre: 'Admin' }
      : over.identity,
  );
  const issueAccess = vi.fn(() => ({
    accessToken: 'A'.repeat(40),
    accessExpiresIn: 900,
  }));
  const read = vi.fn(async (work: (t: PoolClient) => Promise<unknown>) =>
    work(tx),
  );
  const run = vi.fn(
    async (_c: unknown, work: (t: PoolClient) => Promise<unknown>) => work(tx),
  );
  const service = new AdminSessionRefresh({
    sessions: {
      findRefreshCandidate,
      findActive,
      rotateRefresh,
      revokeOwned,
    } as never,
    identities: { findEnabled } as never,
    access: { issueAccess },
    runner: { read, run } as never,
    clock: () => AT,
  });
  return { service, findActive, rotateRefresh, revokeOwned, issueAccess, run };
}

describe('AdminSessionRefresh.refresh', () => {
  it('no emite acceso cuando la sesión vence durante la espera del bloqueo', async () => {
    const { service, issueAccess } = build();
    expect(
      await service.refresh(tx, TOKEN, AT, () => session().expiraEn),
    ).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(issueAccess).not.toHaveBeenCalled();
  });
  it('rota el refresh, mantiene el vencimiento y entrega el nuevo secreto', async () => {
    const { service, rotateRefresh, issueAccess, findActive } = build();
    const r = await service.refresh(tx, TOKEN, AT);
    expect(r).toMatchObject({
      kind: 'success',
      accountId: 'acc',
      sessionId: 'sess',
    });
    const value = (r as { value: Record<string, unknown> }).value;
    expect(value).toMatchObject({
      tokenType: 'Bearer',
      accessExpiresIn: 900,
      sessionExpiresAt: new Date(AT.getTime() + 2 * 3600_000).toISOString(),
      administrador: { id: 'acc', nombre: 'Admin', rol: 'ADMINISTRADOR' },
    });
    expect(String(value.refreshToken)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rotateRefresh).toHaveBeenCalledWith(
      tx,
      'acc',
      'sess',
      hashOf(TOKEN),
      hashOf(String(value.refreshToken)),
      expect.any(Function),
    );
    expect(findActive).toHaveBeenCalledWith(
      tx,
      'acc',
      'sess',
      'ADMINISTRADOR',
      AT,
    );
    // The access is capped by the original expiry, never renewed.
    expect(issueAccess).toHaveBeenCalledWith(
      'acc',
      'sess',
      AT,
      new Date(AT.getTime() + 2 * 3600_000),
    );
  });
  it.each([
    ['token desconocido', { candidate: null }],
    ['sesion no activa o de jugador', { active: null }],
    ['cuenta deshabilitada', { identity: null }],
    [
      'sesion a menos de un segundo de vencer',
      { active: session({ expiraEn: new Date(AT.getTime() + 500) }) },
    ],
  ])('%s: AUTHENTICATION_REQUIRED sin rotar', async (_n, over) => {
    const { service, rotateRefresh } = build(over);
    expect(await service.refresh(tx, TOKEN, AT)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(rotateRefresh).not.toHaveBeenCalled();
  });
  it('un refresh anterior es reutilizacion y revoca la sesion', async () => {
    const { service, revokeOwned, rotateRefresh } = build({
      candidate: { id: 'sess', cuentaId: 'acc', coincidencia: 'ANTERIOR' },
    });
    expect(await service.refresh(tx, TOKEN, AT)).toEqual({
      kind: 'rejected',
      code: 'REFRESH_REUSED',
    });
    expect(revokeOwned).toHaveBeenCalledWith(
      tx,
      'acc',
      'sess',
      expect.any(Function),
    );
    expect(rotateRefresh).not.toHaveBeenCalled();
  });
  it('si pierde la carrera y el token pasa a ser anterior, revoca', async () => {
    const { service, revokeOwned } = build({
      rotated: false,
      again: { id: 'sess', cuentaId: 'acc', coincidencia: 'ANTERIOR' },
    });
    expect(await service.refresh(tx, TOKEN, AT)).toEqual({
      kind: 'rejected',
      code: 'REFRESH_REUSED',
    });
    expect(revokeOwned).toHaveBeenCalledTimes(1);
  });
  it('si pierde la carrera por otra causa, no revoca', async () => {
    const { service, revokeOwned } = build({ rotated: false });
    expect(await service.refresh(tx, TOKEN, AT)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(revokeOwned).not.toHaveBeenCalled();
  });
});

describe('AdminSessionRefresh.logout', () => {
  it('revoca la sesion con contexto de administrador', async () => {
    const { service, revokeOwned, run } = build();
    expect(await service.logout(TOKEN, 'req')).toBe('closed');
    expect(run).toHaveBeenCalledWith(
      { requestId: 'req', tipo: 'ADMINISTRADOR', actorId: 'acc' },
      expect.any(Function),
    );
    expect(revokeOwned).toHaveBeenCalledWith(
      tx,
      'acc',
      'sess',
      expect.any(Function),
    );
  });
  it.each([
    ['token desconocido', { candidate: null }],
    ['sesion inactiva o de jugador', { active: null }],
  ])('%s: rechazado sin revocar', async (_n, over) => {
    const { service, revokeOwned } = build(over);
    expect(await service.logout(TOKEN, 'req')).toBe('rejected');
    expect(revokeOwned).not.toHaveBeenCalled();
  });
});
