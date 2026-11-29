import {
  PLAYER_ECONOMY_LIMIT_PER_ROUTE,
  PlayerEconomyRateLimiterService,
} from './player-economy-rate-limiter.js';

describe('PlayerEconomyRateLimiterService', () => {
  let limiter: PlayerEconomyRateLimiterService;

  beforeEach(() => {
    limiter = new PlayerEconomyRateLimiterService();
  });

  afterEach(() => {
    limiter.onApplicationShutdown();
  });

  it('admite 60 consultas por dirección y ruta en un minuto y limita la siguiente', async () => {
    for (let n = 0; n < PLAYER_ECONOMY_LIMIT_PER_ROUTE; n++) {
      expect(await limiter.check('192.0.2.10', 'economy')).toEqual({
        allowed: true,
      });
    }
    const blocked = await limiter.check('192.0.2.10', 'economy');
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(Number.isInteger(blocked.retryAfterSeconds)).toBe(true);
      expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it('cuenta por separado cada ruta y cada dirección', async () => {
    for (let n = 0; n <= PLAYER_ECONOMY_LIMIT_PER_ROUTE; n++) {
      await limiter.check('192.0.2.10', 'economy');
    }
    expect(await limiter.check('192.0.2.10', 'progress')).toEqual({
      allowed: true,
    });
    expect(await limiter.check('192.0.2.11', 'economy')).toEqual({
      allowed: true,
    });
  });

  it('no guarda la dirección en claro', async () => {
    await limiter.check('192.0.2.10', 'gem_movements');
    const keys = [
      ...(
        limiter as unknown as { storage: { storage: Map<string, unknown> } }
      ).storage.storage.keys(),
    ];
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain('192.0.2.10');
  });
});
