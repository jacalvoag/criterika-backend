import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { SESSION_POSITION_INVALID } from '../security/repositories/session-management.repository.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  decodeSessionCursor,
  encodeSessionCursor,
  isSessionId,
  parseSessionLimit,
  PlayerSessionManagement,
  REVOKE_ROUTE,
} from './player-session-management.js';

const tx = {} as PoolClient;
const ACC = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const CUR = '1c9f4d2b-6e30-4a7b-8d4f-8b2c3d4e5f60';
const OTH = '2d0a5e3c-7f41-4b8c-9e5a-9c3d4e5f6071';
const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const player = {
  accountId: ACC,
  sessionId: CUR,
  actor: { tipo: 'JUGADOR', actorId: ACC },
  identityConfirmedAt: null,
} as VerifiedPlayer;
const row = (id: string, esActual = false) => ({
  id,
  rol: 'JUGADOR' as const,
  creadaEn: new Date('2026-11-28T10:00:00Z'),
  expiraEn: new Date('2026-12-28T10:00:00Z'),
  esActual,
});

function build(
  over: {
    list?: unknown;
    listError?: Error;
    active?: (id: string) => boolean;
    recent?: boolean;
    revoked?: boolean;
    claim?: unknown;
  } = {},
) {
  const calls: string[] = [];
  const listOwned = vi.fn(async () => {
    if (over.listError) throw over.listError;
    return over.list ?? { items: [row(CUR, true)], nextPosition: null };
  });
  const lockOwned = vi.fn(async () => void calls.push('lock'));
  const isOwnedActive = vi.fn(async (_t: unknown, _a: string, id: string) =>
    over.active ? over.active(id) : true,
  );
  const hasRecentConfirmation = vi.fn(async () => over.recent ?? true);
  const revokeOwned = vi.fn(async () => over.revoked ?? true);
  const claim = vi.fn(async () => over.claim ?? { kind: 'NEW', id: 'claim-1' });
  const confirm = vi.fn(async () => undefined);
  const run = vi.fn(
    async (_c: unknown, w: (t: PoolClient) => Promise<unknown>) => w(tx),
  );
  const read = vi.fn(async (w: (t: PoolClient) => Promise<unknown>) => w(tx));
  const clock = vi.fn(() => {
    calls.push('clock');
    return new Date('2026-11-28T12:00:00Z');
  });
  const service = new PlayerSessionManagement({
    runner: { run, read } as never,
    management: {
      listOwned,
      lockOwned,
      isOwnedActive,
      hasRecentConfirmation,
    } as never,
    sessions: { revokeOwned } as never,
    idempotency: { claim, confirm } as never,
    clock,
  });
  return {
    service,
    listOwned,
    lockOwned,
    isOwnedActive,
    hasRecentConfirmation,
    revokeOwned,
    claim,
    confirm,
    run,
    calls,
  };
}

describe('parámetros de listado', () => {
  it.each([
    [undefined, 20],
    ['1', 1],
    ['100', 100],
    ['20', 20],
  ])('límite %s -> %i', (value, expected) => {
    expect(parseSessionLimit(value)).toEqual({ ok: true, value: expected });
  });
  it.each(['0', '101', '-1', '1.5', 'abc', '', ' 5', '0020x', ['1', '2'], 5])(
    'límite inválido %j',
    (value) => {
      expect(parseSessionLimit(value)).toEqual({ ok: false });
    },
  );
  it('el cursor da la vuelta completa y rechaza lo manipulado', () => {
    expect(decodeSessionCursor(encodeSessionCursor(OTH))).toEqual({
      ok: true,
      sessionId: OTH,
    });
    expect(decodeSessionCursor(undefined)).toEqual({
      ok: true,
      sessionId: undefined,
    });
    const forged = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const bad of [
      '',
      'no base64!',
      'a'.repeat(513),
      forged({ v: 2, s: OTH }),
      forged({ v: 1, s: 'no-uuid' }),
      forged({ v: 1, s: OTH, extra: 1 }),
      forged([1, OTH]),
      Buffer.from('{').toString('base64url'),
      ['x'],
    ])
      expect(decodeSessionCursor(bad)).toEqual({ ok: false });
  });
  it('isSessionId solo acepta UUID', () => {
    expect(isSessionId(CUR)).toBe(true);
    expect(isSessionId('no-uuid')).toBe(false);
    expect(isSessionId(undefined)).toBe(false);
  });
});

describe('PlayerSessionManagement.list', () => {
  it('lista vacía', async () => {
    const { service } = build({ list: { items: [], nextPosition: null } });
    expect(
      await service.list(player, { cursor: undefined, limit: undefined }),
    ).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
  });
  it('entrega solo los campos de SessionInfo, marca la actual y arma el cursor', async () => {
    const { service, listOwned } = build({
      list: {
        items: [
          { ...row(CUR, true), secreto: 'x', refresh_hash: 'h', ip: '1.1.1.1' },
          row(OTH),
        ],
        nextPosition: { sessionId: OTH },
      },
    });
    const r = await service.list(player, { cursor: undefined, limit: '2' });
    expect(r).toEqual({
      kind: 'page',
      page: {
        items: [
          {
            id: CUR,
            rol: 'JUGADOR',
            creadaEn: '2026-11-28T10:00:00.000Z',
            expiraEn: '2026-12-28T10:00:00.000Z',
            esActual: true,
          },
          {
            id: OTH,
            rol: 'JUGADOR',
            creadaEn: '2026-11-28T10:00:00.000Z',
            expiraEn: '2026-12-28T10:00:00.000Z',
            esActual: false,
          },
        ],
        nextCursor: encodeSessionCursor(OTH),
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/secreto|refresh_hash|1\.1\.1\.1/);
    expect(listOwned).toHaveBeenCalledWith(
      tx,
      ACC,
      CUR,
      expect.any(Date),
      2,
      undefined,
    );
  });
  it('la identidad del propietario sale de la sesión verificada y el cursor llega como posición', async () => {
    const { service, listOwned } = build();
    await service.list(player, {
      cursor: encodeSessionCursor(OTH),
      limit: undefined,
    });
    expect(listOwned).toHaveBeenCalledWith(tx, ACC, CUR, expect.any(Date), 20, {
      sessionId: OTH,
    });
  });
  it('límite fuera de rango: VALIDATION_FAILED sin tocar la base', async () => {
    const { service, listOwned } = build();
    expect(
      await service.list(player, { cursor: undefined, limit: '101' }),
    ).toEqual({ kind: 'rejected', code: 'VALIDATION_FAILED' });
    expect(listOwned).not.toHaveBeenCalled();
  });
  it('cursor mal formado: INVALID_CURSOR sin tocar la base', async () => {
    const { service, listOwned } = build();
    expect(
      await service.list(player, { cursor: '!!!', limit: undefined }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(listOwned).not.toHaveBeenCalled();
  });
  it('cursor de otra cuenta o inexistente: INVALID_CURSOR', async () => {
    const { service } = build({
      listError: new PersistenceInvariantError(SESSION_POSITION_INVALID),
    });
    expect(
      await service.list(player, {
        cursor: encodeSessionCursor(OTH),
        limit: undefined,
      }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
  });
  it('sesión actual ya no disponible: AUTHENTICATION_REQUIRED', async () => {
    const { service } = build({
      listError: new PersistenceInvariantError('Sesión actual no disponible.'),
    });
    expect(
      await service.list(player, { cursor: undefined, limit: undefined }),
    ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
  });
  it('un error ajeno se propaga', async () => {
    const { service } = build({ listError: new Error('caída') });
    await expect(
      service.list(player, { cursor: undefined, limit: undefined }),
    ).rejects.toThrow('caída');
  });
});

describe('PlayerSessionManagement.revoke de otra sesión', () => {
  it('bloquea, reclama la clave, lee el reloj después, revoca y confirma el 204', async () => {
    const t = build();
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'revoked',
      replayed: false,
    });
    expect(t.run).toHaveBeenCalledWith(
      { requestId: 'req', tipo: 'JUGADOR', actorId: ACC },
      expect.any(Function),
    );
    expect(t.claim).toHaveBeenCalledWith(
      tx,
      {
        cuentaId: ACC,
        sesionId: CUR,
        metodo: 'DELETE',
        ruta: REVOKE_ROUTE,
        clave: KEY,
      },
      { sessionId: OTH },
      expect.any(Date),
      expect.any(Function),
    );
    expect(t.lockOwned).toHaveBeenCalledWith(tx, ACC, [CUR, OTH]);
    // Locks first (account, then sessions), then the claim, then the clock that counts.
    expect(t.calls).toEqual(['lock', 'clock', 'clock']);
    expect(t.revokeOwned).toHaveBeenCalledWith(
      tx,
      ACC,
      OTH,
      expect.any(Function),
    );
    expect(t.confirm).toHaveBeenCalledWith(tx, 'claim-1', 204, null);
  });
  it('una repetición reconocida devuelve el 204 guardado sin ejecutar otra vez', async () => {
    const t = build({
      claim: { kind: 'REPLAY', codigoHttp: 204, respuesta: null },
    });
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'revoked',
      replayed: true,
    });
    expect(t.revokeOwned).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
  });
  it('una repetición no exige confirmación reciente ni que el objetivo siga activo', async () => {
    const t = build({
      claim: { kind: 'REPLAY', codigoHttp: 204, respuesta: null },
      recent: false,
      active: (id) => id === CUR,
    });
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'revoked',
      replayed: true,
    });
    expect(t.hasRecentConfirmation).not.toHaveBeenCalled();
    expect(t.isOwnedActive).toHaveBeenCalledTimes(1);
    expect(t.isOwnedActive).toHaveBeenCalledWith(
      tx,
      ACC,
      CUR,
      expect.any(Date),
    );
  });
  it.each(['REPLAY', 'MISMATCH', 'IN_PROGRESS', 'EXPIRED'])(
    'con la sesión solicitante inactiva, un resultado %s recuperado se convierte en 401',
    async (kind) => {
      const t = build({
        claim: { kind, codigoHttp: 204, respuesta: null },
        active: () => false,
      });
      expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      expect(t.revokeOwned).not.toHaveBeenCalled();
    },
  );
  it('la comprobación usa una hora posterior a la espera del almacén', async () => {
    const t = build();
    let waited = false;
    t.claim.mockImplementation(async () => {
      waited = true;
      return { kind: 'NEW', id: 'claim-1' };
    });
    t.isOwnedActive.mockImplementation(async () => {
      expect(waited).toBe(true);
      return true;
    });
    await t.service.revoke(player, OTH, KEY, 'req');
    expect(t.calls).toEqual(['lock', 'clock', 'clock']);
  });
  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ])('clave %s -> %s sin efectos', async (kind, code) => {
    const t = build({ claim: { kind } });
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'rejected',
      code,
    });
    expect(t.revokeOwned).not.toHaveBeenCalled();
  });
  it('sin confirmación reciente: REAUTHENTICATION_REQUIRED y no revoca ni confirma', async () => {
    const t = build({ recent: false });
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect(t.revokeOwned).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
  });
  it('sesión solicitante ya no activa: AUTHENTICATION_REQUIRED antes de mirar la confirmación', async () => {
    const t = build({ active: (id) => id !== CUR });
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(t.hasRecentConfirmation).not.toHaveBeenCalled();
  });
  it.each([
    [
      'inexistente, ajena, vencida o revocada',
      { active: (id: string) => id === CUR },
    ],
    ['perdió la carrera al revocar', { revoked: false }],
  ])('objetivo %s: RESOURCE_NOT_FOUND sin confirmar', async (_n, over) => {
    const t = build(over);
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(t.confirm).not.toHaveBeenCalled();
  });
  it('la confirmación se comprueba antes que la existencia: ajeno e inexistente responden igual sin confirmación', async () => {
    const t = build({ recent: false, active: (id) => id === CUR });
    expect(await t.service.revoke(player, OTH, KEY, 'req')).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
  });
  it('un UUID en mayúsculas es la misma sesión', async () => {
    const t = build();
    await t.service.revoke(player, OTH.toUpperCase(), KEY, 'req');
    expect(t.revokeOwned).toHaveBeenCalledWith(
      tx,
      ACC,
      OTH,
      expect.any(Function),
    );
  });
});

describe('PlayerSessionManagement.revoke de la sesión actual', () => {
  it('revoca sin guardar respuesta de repetición', async () => {
    const t = build();
    expect(await t.service.revoke(player, CUR, KEY, 'req')).toEqual({
      kind: 'revoked',
      replayed: false,
    });
    expect(t.claim).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.lockOwned).toHaveBeenCalledWith(tx, ACC, [CUR]);
    expect(t.revokeOwned).toHaveBeenCalledWith(
      tx,
      ACC,
      CUR,
      expect.any(Function),
    );
  });
  it('también exige confirmación reciente', async () => {
    const t = build({ recent: false });
    expect(await t.service.revoke(player, CUR, KEY, 'req')).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect(t.revokeOwned).not.toHaveBeenCalled();
  });
});
