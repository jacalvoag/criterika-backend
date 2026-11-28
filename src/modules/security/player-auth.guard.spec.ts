import type { ExecutionContext } from '@nestjs/common';
import {
  currentPlayerFrom,
  PlayerAuthenticationRequiredError,
  PlayerAuthGuard,
} from './player-auth.guard.js';
import type { PlayerSessionVerifier } from './player-session-verifier.js';

const player = {
  accountId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: {
    tipo: 'JUGADOR' as const,
    actorId: '11111111-1111-4111-8111-111111111111',
  },
  identityConfirmedAt: null,
};
function http(authorization?: string) {
  const request: Record<PropertyKey, unknown> = { headers: { authorization } };
  const response = { setHeader: vi.fn() };
  const context = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
  return { request, response, context };
}
const guard = (result: Awaited<ReturnType<PlayerSessionVerifier['verify']>>) =>
  new PlayerAuthGuard({
    verify: vi.fn().mockResolvedValue(result),
  } as unknown as PlayerSessionVerifier);

describe('PlayerAuthGuard', () => {
  it('deja pasar y expone el jugador verificado al decorador', async () => {
    const { request, context } = http('Bearer t');
    await expect(
      guard({ ok: true, player }).canActivate(context),
    ).resolves.toBe(true);
    expect(currentPlayerFrom(request)).toEqual(player);
  });

  it('responde 401 AUTHENTICATION_REQUIRED sin detalle interno', async () => {
    const { request, response, context } = http('Bearer t');
    const error = await guard({
      ok: false,
      reason: 'SESSION_INACTIVE',
      code: 'AUTHENTICATION_REQUIRED',
    })
      .canActivate(context)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlayerAuthenticationRequiredError);
    const exception = error as PlayerAuthenticationRequiredError;
    expect(exception.getStatus()).toBe(401);
    expect(exception.getResponse()).toMatchObject({
      status: 401,
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(JSON.stringify(exception.getResponse())).not.toContain(
      'SESSION_INACTIVE',
    );
    expect(response.setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      'Bearer',
    );
    expect(() => currentPlayerFrom(request)).toThrow(
      PlayerAuthenticationRequiredError,
    );
  });

  it('el decorador falla cerrado si el guard no se ejecutó', () => {
    expect(() => currentPlayerFrom({ headers: {} })).toThrow(
      PlayerAuthenticationRequiredError,
    );
    expect(() => currentPlayerFrom(undefined)).toThrow(
      PlayerAuthenticationRequiredError,
    );
  });
});
