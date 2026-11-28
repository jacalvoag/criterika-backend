import { PlayerAuthenticationRequiredError } from './player-auth.guard.js';
import { SessionAuthGuard, currentSessionFrom } from './session-auth.guard.js';

const PLAYER = {
  accountId: 'p',
  sessionId: 's',
  actor: { tipo: 'JUGADOR', actorId: 'p' },
  identityConfirmedAt: null,
};
const ADMIN = {
  accountId: 'a',
  sessionId: 't',
  actor: { tipo: 'ADMINISTRADOR', actorId: 'a' },
  identityConfirmedAt: null,
  permissions: [],
};
const ctx = (request: object) =>
  ({
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ setHeader: vi.fn() }),
    }),
  }) as never;

describe('SessionAuthGuard', () => {
  it('acepta jugador sin consultar al verificador de administrador', async () => {
    const admins = { verify: vi.fn() };
    const guard = new SessionAuthGuard(
      { verify: async () => ({ ok: true, player: PLAYER }) } as never,
      admins as never,
    );
    const request = { headers: {} };
    expect(await guard.canActivate(ctx(request))).toBe(true);
    expect(currentSessionFrom(request)).toBe(PLAYER);
    expect(admins.verify).not.toHaveBeenCalled();
  });
  it('acepta administrador cuando el token no es de jugador', async () => {
    const guard = new SessionAuthGuard(
      { verify: async () => ({ ok: false }) } as never,
      { verify: async () => ({ ok: true, admin: ADMIN }) } as never,
    );
    const request = { headers: {} };
    expect(await guard.canActivate(ctx(request))).toBe(true);
    expect(currentSessionFrom(request)).toBe(ADMIN);
  });
  it('rechaza si ninguno lo acepta', async () => {
    const guard = new SessionAuthGuard(
      { verify: async () => ({ ok: false }) } as never,
      { verify: async () => ({ ok: false }) } as never,
    );
    await expect(
      guard.canActivate(ctx({ headers: {} })),
    ).rejects.toBeInstanceOf(PlayerAuthenticationRequiredError);
  });
  it('currentSessionFrom sin guarda: 401', () => {
    expect(() => currentSessionFrom({})).toThrow(
      PlayerAuthenticationRequiredError,
    );
  });
});
