import type { ExecutionContext } from '@nestjs/common';
import { PlayerAuthGuard } from './player-auth.guard.js';
import type {
  PlayerSessionVerifier,
  VerifiedPlayer,
} from './player-session-verifier.js';
import {
  RecentIdentityGuard,
  ReauthenticationRequiredError,
} from './recent-identity.guard.js';

const now = new Date('2026-11-28T12:00:00Z');
const player = (identityConfirmedAt: Date | null): VerifiedPlayer => ({
  accountId: 'a',
  sessionId: 's',
  actor: { tipo: 'JUGADOR', actorId: 'a' },
  identityConfirmedAt,
});

async function run(confirmed: Date | null) {
  const request: Record<PropertyKey, unknown> = { headers: {} };
  const context = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ setHeader: vi.fn() }),
    }),
  } as unknown as ExecutionContext;
  await new PlayerAuthGuard({
    verify: vi.fn().mockResolvedValue({ ok: true, player: player(confirmed) }),
  } as unknown as PlayerSessionVerifier).canActivate(context);
  return new RecentIdentityGuard(() => now).canActivate(context);
}

describe('RecentIdentityGuard', () => {
  it('deja pasar con una confirmación de menos de cinco minutos', async () => {
    expect(await run(new Date(now.getTime() - 60_000))).toBe(true);
  });
  it.each([
    ['sin confirmación', null],
    ['vencida', new Date(now.getTime() - 300_000)],
    ['futura', new Date(now.getTime() + 1000)],
  ])('%s: 403 REAUTHENTICATION_REQUIRED', async (_n, confirmed) => {
    const error = await run(confirmed).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReauthenticationRequiredError);
    expect((error as ReauthenticationRequiredError).getStatus()).toBe(403);
    expect(
      (error as ReauthenticationRequiredError).getResponse(),
    ).toMatchObject({ code: 'REAUTHENTICATION_REQUIRED' });
  });
  it('sin pasar antes por PlayerAuthGuard falla cerrado con 401', async () => {
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    } as unknown as ExecutionContext;
    expect(() =>
      new RecentIdentityGuard(() => now).canActivate(context),
    ).toThrow(expect.objectContaining({ status: 401 }));
  });
});
