import type { PoolClient } from 'pg';
import {
  PlayerAcceptancesService,
  decodeAcceptanceCursor,
  encodeAcceptanceCursor,
  projectAcceptance,
  type PlayerAcceptancesDependencies,
} from './player-acceptances.js';
import type { LegalAcceptanceSnapshot } from './repositories/legal-acceptance.repository.js';

const ACCOUNT = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const SESSION = '1c9f4d2b-6e3a-4a7b-8d4f-8b2c3d4e5f60';
const TERMS = '2d0a5e3c-7f4b-4b8c-9e50-9c3d4e5f6071';
const NOTICE = '3e1b6f4d-805c-4c9d-8f61-ad4e5f607182';
const KEY = '4f2c705e-916d-4dae-9072-be5f60718293';
const tx = {} as PoolClient;
const player = {
  accountId: ACCOUNT,
  sessionId: SESSION,
  actor: { tipo: 'JUGADOR' as const, actorId: ACCOUNT },
  identityConfirmedAt: null,
};
const snapshot = (id = '5a3d816f-a27e-4ebf-8183-cf6071829304') =>
  ({
    id,
    usuarioId: ACCOUNT,
    aceptadaEn: new Date('2026-11-28T12:00:00Z'),
    ip: '192.0.2.10',
    terminosVersionId: TERMS,
    avisoVersionId: NOTICE,
    aceptaTerminos: true,
    reconoceAvisoPresentado: true,
    consienteFinalidadesIds: ['cuenta'],
  }) satisfies LegalAcceptanceSnapshot;
const body = (extra: Record<string, unknown> = {}) => ({
  terminosVersionId: TERMS.toUpperCase(),
  avisoVersionId: NOTICE,
  aceptaTerminos: true,
  reconoceAvisoPresentado: true,
  consienteFinalidadesIds: ['cuenta', 'aprendizaje'],
  ...extra,
});

function build(overrides: Partial<PlayerAcceptancesDependencies> = {}) {
  const calls: string[] = [];
  const active = vi.fn().mockResolvedValue(true);
  const claim = vi.fn().mockResolvedValue({ kind: 'NEW', id: 'claim-1' });
  const confirm = vi.fn().mockResolvedValue(undefined);
  const createOwned = vi
    .fn()
    .mockResolvedValue({ ok: true, value: snapshot() });
  const listOwned = vi
    .fn()
    .mockResolvedValue({ items: [snapshot()], nextPosition: null });
  const lockOwned = vi.fn().mockImplementation(async () => {
    calls.push('lock');
  });
  claim.mockImplementation(async () => {
    calls.push('claim');
    return { kind: 'NEW', id: 'claim-1' };
  });
  createOwned.mockImplementation(async () => {
    calls.push('create');
    return { ok: true, value: snapshot() };
  });
  const contexts: unknown[] = [];
  const deps: PlayerAcceptancesDependencies = {
    runner: {
      read: (work) => work(tx),
      run: (context, work) => {
        contexts.push(context);
        return work(tx);
      },
    },
    acceptances: { listOwned, createOwned },
    management: { lockOwned, isOwnedActive: active },
    idempotency: { claim, confirm },
    ...overrides,
  };
  return {
    service: new PlayerAcceptancesService(deps),
    calls,
    active,
    claim,
    confirm,
    createOwned,
    listOwned,
    lockOwned,
    contexts,
  };
}
const input = (b: unknown = body()) => ({
  body: b,
  key: KEY,
  ip: '192.0.2.10',
  requestId: 'req-1',
});

describe('cursor de aceptaciones', () => {
  it('es opaco, versionado y se decodifica a minúsculas', () => {
    const cursor = encodeAcceptanceCursor(TERMS);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeAcceptanceCursor(cursor)).toEqual({
      ok: true,
      acceptanceId: TERMS,
    });
    expect(decodeAcceptanceCursor(undefined)).toEqual({
      ok: true,
      acceptanceId: undefined,
    });
  });
  it.each([
    '',
    'no es base64!',
    'e30',
    Buffer.from('{"v":2,"a":"' + TERMS + '"}').toString('base64url'),
    Buffer.from('{"v":1,"a":"x"}').toString('base64url'),
    Buffer.from('{"v":1,"a":"' + TERMS + '","u":1}').toString('base64url'),
    'a'.repeat(513),
    ['a', 'b'],
  ])('rechaza el cursor %j', (cursor) => {
    expect(decodeAcceptanceCursor(cursor)).toEqual({ ok: false });
  });
});

describe('proyección', () => {
  it('solo las columnas del contrato, con fecha UTC', () => {
    expect(
      projectAcceptance({
        ...snapshot(),
        hash: 'x',
      } as LegalAcceptanceSnapshot),
    ).toEqual({
      id: '5a3d816f-a27e-4ebf-8183-cf6071829304',
      usuarioId: ACCOUNT,
      aceptadaEn: '2026-11-28T12:00:00.000Z',
      ip: '192.0.2.10',
      terminosVersionId: TERMS,
      avisoVersionId: NOTICE,
      aceptaTerminos: true,
      reconoceAvisoPresentado: true,
      consienteFinalidadesIds: ['cuenta'],
    });
  });
});

describe('PlayerAcceptancesService.list', () => {
  it('usa la cuenta del guard y revalida la sesión en la lectura', async () => {
    const t = build();
    const result = await t.service.list(player, {
      cursor: undefined,
      limit: undefined,
    });
    expect(result).toMatchObject({
      kind: 'page',
      page: { nextCursor: null },
    });
    expect(t.active).toHaveBeenCalledWith(
      tx,
      ACCOUNT,
      SESSION,
      expect.any(Date),
    );
    expect(t.listOwned).toHaveBeenCalledWith(tx, ACCOUNT, 20, undefined);
  });
  it('sesión no vigente: no consulta el historial', async () => {
    const t = build();
    t.active.mockResolvedValue(false);
    expect(
      await t.service.list(player, { cursor: undefined, limit: undefined }),
    ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
    expect(t.listOwned).not.toHaveBeenCalled();
  });
  it.each(['0', '101', '1.5', '-1', 'abc', '', ['1', '2']])(
    'límite %j inválido',
    async (limit) => {
      const t = build();
      expect(
        await t.service.list(player, { cursor: undefined, limit }),
      ).toEqual({ kind: 'rejected', code: 'VALIDATION_FAILED' });
      expect(t.listOwned).not.toHaveBeenCalled();
    },
  );
  it('cursor mal formado o ancla inexistente es INVALID_CURSOR', async () => {
    const t = build();
    expect(
      await t.service.list(player, { cursor: 'zzz', limit: undefined }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    const { AcceptancePositionError } =
      await import('./repositories/legal-acceptance.repository.js');
    t.listOwned.mockRejectedValue(new AcceptancePositionError());
    expect(
      await t.service.list(player, {
        cursor: encodeAcceptanceCursor(TERMS),
        limit: '5',
      }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
  });
  it('emite el cursor siguiente con el ancla del repositorio', async () => {
    const t = build();
    t.listOwned.mockResolvedValue({
      items: [snapshot()],
      nextPosition: { acceptanceId: TERMS },
    });
    const result = await t.service.list(player, {
      cursor: undefined,
      limit: '1',
    });
    expect(result).toMatchObject({
      kind: 'page',
      page: { nextCursor: encodeAcceptanceCursor(TERMS) },
    });
  });
});

describe('PlayerAcceptancesService.create', () => {
  it('bloquea cuenta y sesión antes de reclamar y de validar la selección', async () => {
    const t = build();
    const result = await t.service.create(player, input());
    expect(t.calls).toEqual(['lock', 'claim', 'create']);
    expect(result).toMatchObject({
      kind: 'created',
      replayed: false,
      acceptance: { id: '5a3d816f-a27e-4ebf-8183-cf6071829304' },
    });
    expect(t.contexts).toEqual([
      { requestId: 'req-1', tipo: 'JUGADOR', actorId: ACCOUNT },
    ]);
    expect(t.confirm).toHaveBeenCalledWith(
      tx,
      'claim-1',
      201,
      expect.objectContaining({ usuarioId: ACCOUNT }),
    );
  });
  it('normaliza solo representaciones equivalentes: mayúsculas y orden', async () => {
    const t = build();
    await t.service.create(player, input());
    const fingerprint = t.claim.mock.calls[0][2];
    expect(fingerprint).toEqual({
      terminosVersionId: TERMS,
      avisoVersionId: NOTICE,
      aceptaTerminos: true,
      reconoceAvisoPresentado: true,
      consienteFinalidadesIds: ['aprendizaje', 'cuenta'],
    });
    expect(t.claim.mock.calls[0][0]).toBe(tx);
    expect(t.claim.mock.calls[0][1]).toMatchObject({
      metodo: 'POST',
      ruta: '/api/v1/me/acceptances',
      clave: KEY,
    });
    expect(t.claim.mock.calls[0][4]).toEqual(expect.any(Function));
  });
  it('el cuerpo no puede traer cuenta, IP, fecha ni campos operativos', async () => {
    for (const extra of [
      { usuarioId: ACCOUNT },
      { ip: '203.0.113.9' },
      { aceptadaEn: '2020-01-01T00:00:00Z' },
      { estado: 'ACEPTADA' },
    ]) {
      const t = build();
      expect(await t.service.create(player, input(body(extra)))).toEqual({
        kind: 'rejected',
        code: 'VALIDATION_FAILED',
      });
      expect(t.lockOwned).not.toHaveBeenCalled();
    }
  });
  it.each([
    [{ aceptaTerminos: false }],
    [{ reconoceAvisoPresentado: undefined }],
    [{ aceptaTerminos: 'true' }],
    [{ terminosVersionId: 'no-uuid' }],
    [{ consienteFinalidadesIds: ['cuenta', 'cuenta'] }],
    [{ consienteFinalidadesIds: [] }],
    [{ consienteFinalidadesIds: ['Cuenta'] }],
  ])('estructura inválida %j: 422 sin tocar la base', async (extra) => {
    const t = build();
    expect(await t.service.create(player, input(body(extra)))).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
    expect(t.lockOwned).not.toHaveBeenCalled();
  });
  it.each([
    ['LEGAL_VERSION_OUTDATED', 'LEGAL_VERSION_OUTDATED'],
    ['LEGAL_CONFIGURATION_MISSING', 'LEGAL_CONFIGURATION_MISSING'],
    ['INVALID_PURPOSES', 'VALIDATION_FAILED'],
    ['ACCOUNT_UNAVAILABLE', 'AUTHENTICATION_REQUIRED'],
  ])(
    'rechazo legal %s es %s y revierte, sin confirmar',
    async (reason, code) => {
      const t = build();
      t.createOwned.mockResolvedValue({ ok: false, reason });
      expect(await t.service.create(player, input())).toEqual({
        kind: 'rejected',
        code,
      });
      expect(t.confirm).not.toHaveBeenCalled();
    },
  );
  it('una sesión que vence durante la espera legal revierte la evidencia', async () => {
    const t = build();
    t.active.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await t.service.create(player, input())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(t.createOwned).toHaveBeenCalledTimes(1);
    expect(t.confirm).not.toHaveBeenCalled();
  });
  it('un replay devuelve la evidencia original, sin validar versiones ni crear otra', async () => {
    const t = build();
    const stored = projectAcceptance(snapshot());
    t.claim.mockResolvedValue({ kind: 'REPLAY', respuesta: stored });
    expect(await t.service.create(player, input())).toEqual({
      kind: 'created',
      acceptance: stored,
      replayed: true,
    });
    expect(t.createOwned).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
  });
  it('un replay exige sesión vigente', async () => {
    const t = build();
    t.claim.mockResolvedValue({ kind: 'REPLAY', respuesta: {} });
    t.active.mockResolvedValue(false);
    expect(await t.service.create(player, input())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });
  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ])('reclamación %s es %s sin efecto', async (kind, code) => {
    const t = build();
    t.claim.mockResolvedValue({ kind });
    expect(await t.service.create(player, input())).toEqual({
      kind: 'rejected',
      code,
    });
    expect(t.createOwned).not.toHaveBeenCalled();
  });
  it('los errores inesperados no se convierten en resultados normales', async () => {
    const t = build();
    t.createOwned.mockRejectedValue(new Error('fallo'));
    await expect(t.service.create(player, input())).rejects.toThrow('fallo');
  });
});
