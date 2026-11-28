import type { PoolClient } from 'pg';
import { CredentialAttemptLimiter } from './credential-attempt-limiter.js';
import {
  hasRecentIdentity,
  parseReauthenticationInput,
  SessionReauthentication,
} from './session-reauthentication.js';

const principal = {
  accountId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: {
    tipo: 'JUGADOR' as const,
    actorId: '11111111-1111-4111-8111-111111111111',
  },
};
const now = new Date('2026-11-28T12:00:00Z');
const tx = {} as PoolClient;

function build(
  over: {
    stored?: string | null;
    valid?: boolean;
    confirmed?: boolean;
    clock?: () => Date;
  } = {},
) {
  const limiter = new CredentialAttemptLimiter();
  const readCredential = vi
    .fn()
    .mockResolvedValue(over.stored === undefined ? 'hash' : over.stored);
  const confirm = vi.fn().mockResolvedValue(over.confirmed ?? true);
  const verify = vi.fn().mockResolvedValue(over.valid ?? true);
  const run = vi.fn(async (_c: unknown, work: (t: PoolClient) => unknown) =>
    work(tx),
  );
  const service = new SessionReauthentication({
    runner: { read: (w: (t: PoolClient) => never) => w(tx), run } as never,
    identities: { readCredential, confirm },
    passwords: { verify },
    limiter,
    clock: over.clock ?? (() => now),
  });
  return { service, readCredential, confirm, verify, run, limiter };
}

describe('parseReauthenticationInput', () => {
  it.each([
    [{ contrasena: 'Ejemplo-seguro-2026' }, true],
    [{ contrasena: 'corta' }, false],
    [{ contrasena: 'x'.repeat(129) }, false],
    [{ contrasena: 'Ejemplo-seguro-2026', otro: 1 }, false],
    [{ contrasena: 'Ejemplo\0seguro-2026' }, false],
    [{ contrasena: 12345678901234 }, false],
    [null, false],
    [[], false],
  ])('%j -> %s', (body, ok) => {
    expect(parseReauthenticationInput(body).ok).toBe(ok);
  });
  it('cuenta puntos de código y no trunca', () => {
    const value = '😀'.repeat(12);
    expect(parseReauthenticationInput({ contrasena: value })).toEqual({
      ok: true,
      value,
    });
  });
});

describe('hasRecentIdentity', () => {
  const at = (ms: number) => new Date(now.getTime() + ms);
  it.each([
    [null, false],
    [at(0), true],
    [at(-299_999), true],
    [at(-300_000), false],
    [at(1), false],
  ])('%s', (confirmed, expected) => {
    expect(hasRecentIdentity(confirmed, now)).toBe(expected);
  });
});

describe('SessionReauthentication', () => {
  it('devuelve la misma hora posterior al bloqueo usada para confirmar', async () => {
    let current = now;
    const { service, confirm } = build({ clock: () => current });
    const later = new Date(now.getTime() + 10_000);
    confirm.mockImplementation(async (...args: unknown[]) => {
      current = later;
      expect((args[5] as () => Date)()).toEqual(later);
      return true;
    });
    expect(
      await service.confirm(principal, 'Ejemplo-seguro-2026', 'req'),
    ).toEqual({
      kind: 'confirmed',
      confirmadaEn: later.toISOString(),
      validaHasta: new Date(later.getTime() + 300_000).toISOString(),
    });
  });
  it('confirma con contraseña correcta y devuelve la ventana de cinco minutos', async () => {
    const { service, confirm, run } = build();
    const r = await service.confirm(principal, 'Ejemplo-seguro-2026', 'req');
    expect(r).toEqual({
      kind: 'confirmed',
      confirmadaEn: '2026-11-28T12:00:00.000Z',
      validaHasta: '2026-11-28T12:05:00.000Z',
    });
    expect(confirm).toHaveBeenCalledWith(
      tx,
      principal.accountId,
      principal.sessionId,
      'hash',
      now,
      expect.any(Function),
    );
    expect(run).toHaveBeenCalledWith(
      { requestId: 'req', tipo: 'JUGADOR', actorId: principal.accountId },
      expect.any(Function),
    );
  });
  it('contraseña incorrecta: rechaza sin confirmar y cuenta el fallo', async () => {
    const { service, confirm } = build({ valid: false });
    expect(await service.confirm(principal, 'x'.repeat(12), 'r')).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    expect(confirm).not.toHaveBeenCalled();
  });
  it('tras cinco fallos limita sin verificar más contraseñas', async () => {
    const { service, verify } = build({ valid: false });
    for (let i = 0; i < 5; i++)
      await service.confirm(principal, 'x'.repeat(12), 'r');
    const r = await service.confirm(principal, 'x'.repeat(12), 'r');
    expect(r).toMatchObject({ kind: 'rejected', code: 'RATE_LIMITED' });
    expect(verify).toHaveBeenCalledTimes(5);
  });
  it('cuenta inexistente o no habilitada: AUTHENTICATION_REQUIRED', async () => {
    const { service, verify } = build({ stored: null });
    expect(await service.confirm(principal, 'x'.repeat(12), 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(verify).not.toHaveBeenCalled();
  });
  it('si la credencial cambió o la sesión ya no está activa, no confirma', async () => {
    const { service, limiter } = build({ confirmed: false });
    expect(await service.confirm(principal, 'x'.repeat(12), 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(limiter.retryAfterSeconds(principal.accountId, now)).toBe(0);
  });
});
