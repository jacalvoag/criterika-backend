import type { PoolClient } from 'pg';
import { CredentialAttemptLimiter } from './credential-attempt-limiter.js';
import {
  parsePlayerPasswordChangeInput,
  PlayerPasswordChangeService,
} from './player-password-change.js';

const player = {
  accountId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: {
    tipo: 'JUGADOR' as const,
    actorId: '11111111-1111-4111-8111-111111111111',
  },
  identityConfirmedAt: null,
};
const now = new Date('2026-11-28T12:00:00Z');
const tx = {} as PoolClient;
const input = {
  currentPassword: 'Actual-segura-2026',
  newPassword: 'Nueva-segura-2026',
};

function build(
  over: {
    stored?: string | null;
    valid?: boolean;
    active?: boolean;
    outcome?: 'changed' | 'credential_conflict' | 'unavailable';
  } = {},
) {
  const order: string[] = [];
  const limiter = new CredentialAttemptLimiter();
  const findOwnedCredential = vi.fn(async () => {
    order.push('read');
    return over.stored === undefined ? 'stored' : over.stored;
  });
  const changeOwned = vi.fn(async () => {
    order.push('change');
    return over.outcome ?? 'changed';
  });
  const findActive = vi.fn(async () => {
    order.push('active');
    return over.active === false ? null : { id: 's' };
  });
  const verify = vi.fn(async () => {
    order.push('verify');
    return over.valid ?? true;
  });
  const hash = vi.fn(async () => {
    order.push('hash');
    return 'next';
  });
  const run = vi.fn(async (_c: unknown, work: (t: PoolClient) => unknown) => {
    order.push('run');
    return work(tx);
  });
  const service = new PlayerPasswordChangeService({
    runner: { read: (w: (t: PoolClient) => never) => w(tx), run } as never,
    credentials: { findOwnedCredential, changeOwned },
    sessions: { findActive },
    passwords: { verify, hash },
    limiter,
    clock: () => now,
  });
  return {
    service,
    order,
    run,
    findOwnedCredential,
    findActive,
    changeOwned,
    hash,
    verify,
    limiter,
  };
}

describe('parsePlayerPasswordChangeInput', () => {
  const ok = {
    contrasenaActual: 'Actual-segura-2026',
    nuevaContrasena: 'Nueva-segura-2026',
  };
  it('acepta el objeto cerrado del contrato', () => {
    expect(parsePlayerPasswordChangeInput(ok)).toEqual({
      ok: true,
      value: input,
    });
  });
  it.each([
    { ...ok, extra: 1 },
    { contrasenaActual: ok.contrasenaActual },
    { ...ok, nuevaContrasena: 'corta' },
    { ...ok, contrasenaActual: 'x'.repeat(129) },
    { ...ok, nuevaContrasena: 'Nueva\0segura-2026' },
    { ...ok, nuevaContrasena: 12345678901234 },
    null,
    [],
  ])('rechaza %j', (body) => {
    expect(parsePlayerPasswordChangeInput(body).ok).toBe(false);
  });
});

describe('PlayerPasswordChangeService', () => {
  it('rechaza una sesión revocada antes del bloqueo sin cambiar la contraseña', async () => {
    const { service, order, findOwnedCredential, changeOwned } = build({
      active: false,
    });
    expect(await service.change(player, input, 'req')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(findOwnedCredential).toHaveBeenLastCalledWith(
      tx,
      player.accountId,
      true,
    );
    expect(order).toEqual(['read', 'verify', 'hash', 'run', 'read', 'active']);
    expect(changeOwned).not.toHaveBeenCalled();
  });
  it('detecta la credencial cambiada bajo bloqueo antes de autorizar', async () => {
    const { service, findOwnedCredential, findActive, changeOwned } = build();
    findOwnedCredential
      .mockResolvedValueOnce('stored')
      .mockResolvedValueOnce('changed');
    expect(await service.change(player, input, 'req')).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
    expect(findActive).not.toHaveBeenCalled();
    expect(changeOwned).not.toHaveBeenCalled();
  });
  it('verifica y deriva fuera del SQL, y luego cambia dentro de la transacción', async () => {
    const { service, order, run, changeOwned } = build();
    expect(await service.change(player, input, 'req')).toEqual({
      kind: 'changed',
    });
    expect(order).toEqual([
      'read',
      'verify',
      'hash',
      'run',
      'read',
      'active',
      'change',
    ]);
    expect(run).toHaveBeenCalledWith(
      { requestId: 'req', tipo: 'JUGADOR', actorId: player.accountId },
      expect.any(Function),
    );
    expect(changeOwned).toHaveBeenCalledWith(
      tx,
      player.accountId,
      'stored',
      'next',
      expect.any(Function),
    );
  });
  it('contraseña actual incorrecta: 401 sin derivar ni cambiar', async () => {
    const { service, hash, run } = build({ valid: false });
    expect(await service.change(player, input, 'r')).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    expect(hash).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
  it('la misma contraseña se rechaza como validación, sin escribir', async () => {
    const { service, run } = build();
    expect(
      await service.change(
        player,
        {
          currentPassword: 'Actual-segura-2026',
          newPassword: 'Actual-segura-2026',
        },
        'r',
      ),
    ).toEqual({ kind: 'rejected', code: 'VALIDATION_FAILED' });
    expect(run).not.toHaveBeenCalled();
  });
  it('cinco fallos bloquean al sexto intento sin verificar', async () => {
    const { service, verify } = build({ valid: false });
    for (let i = 0; i < 5; i++) await service.change(player, input, 'r');
    expect(await service.change(player, input, 'r')).toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(verify).toHaveBeenCalledTimes(5);
  });
  it('sesión ya no activa: no cambia nada', async () => {
    const { service, changeOwned } = build({ active: false });
    expect(await service.change(player, input, 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(changeOwned).not.toHaveBeenCalled();
  });
  it.each([
    ['credential_conflict', 'STATE_CONFLICT'],
    ['unavailable', 'AUTHENTICATION_REQUIRED'],
  ] as const)('%s se traduce a %s sin detalles', async (outcome, code) => {
    const { service } = build({ outcome });
    expect(await service.change(player, input, 'r')).toEqual({
      kind: 'rejected',
      code,
    });
  });
  it('cuenta inexistente: AUTHENTICATION_REQUIRED', async () => {
    const { service, verify } = build({ stored: null });
    expect(await service.change(player, input, 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(verify).not.toHaveBeenCalled();
  });
});
