import type { PoolClient } from 'pg';
import { PlayerLogoutService } from './player-logout.js';

const player = {
  accountId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  actor: {
    tipo: 'JUGADOR' as const,
    actorId: '11111111-1111-4111-8111-111111111111',
  },
  identityConfirmedAt: null,
};
const tx = {} as PoolClient;

function build(revoked = true) {
  const run = vi.fn(async (_c: unknown, work: (t: PoolClient) => unknown) =>
    work(tx),
  );
  const revokeOwned = vi.fn().mockResolvedValue(revoked);
  const at = new Date('2026-11-28T21:00:00Z');
  return {
    run,
    revokeOwned,
    at,
    service: new PlayerLogoutService({
      runner: { run } as never,
      sessions: { revokeOwned },
      clock: () => at,
    }),
  };
}

describe('PlayerLogoutService', () => {
  it('revoca solo la sesión del token dentro del contexto del jugador', async () => {
    const { service, run, revokeOwned, at } = build();
    await service.logout(player, 'req-1');
    expect(run).toHaveBeenCalledWith(
      { requestId: 'req-1', tipo: 'JUGADOR', actorId: player.accountId },
      expect.any(Function),
    );
    expect(revokeOwned).toHaveBeenCalledTimes(1);
    const [txArg, account, session, clock] = revokeOwned.mock.calls[0];
    expect([txArg, account, session]).toEqual([
      tx,
      player.accountId,
      player.sessionId,
    ]);
    expect(clock()).toEqual(at);
  });

  it('una sesión ya revocada sigue siendo un cierre correcto', async () => {
    const { service } = build(false);
    await expect(service.logout(player, 'req-2')).resolves.toBeUndefined();
  });

  it('propaga los fallos de la transacción', async () => {
    const { service, run } = build();
    run.mockRejectedValue(new Error('fallo'));
    await expect(service.logout(player, 'req-3')).rejects.toThrow('fallo');
  });
});
