import {
  LIFE_PURCHASE_LIMIT_PER_IP,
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

  it('la compra de vidas admite 20 por dirección en un minuto y limita la siguiente', async () => {
    for (let n = 0; n < LIFE_PURCHASE_LIMIT_PER_IP; n++) {
      expect(await limiter.check('192.0.2.10', 'life_purchases')).toEqual({
        allowed: true,
      });
    }
    expect(LIFE_PURCHASE_LIMIT_PER_IP).toBe(20);
    expect(await limiter.check('192.0.2.10', 'life_purchases')).toMatchObject({
      allowed: false,
    });
    expect(await limiter.check('192.0.2.11', 'life_purchases')).toEqual({
      allowed: true,
    });
  });

  it.each([
    'life_packages',
    'life_purchase_receipt',
    'economy',
    'progress',
    'gem_movements',
  ] as const)('%s conserva 60 por dirección y ruta', async (route) => {
    for (let n = 0; n < 60; n++) {
      expect(await limiter.check('192.0.2.10', route)).toEqual({
        allowed: true,
      });
    }
    expect(await limiter.check('192.0.2.10', route)).toMatchObject({
      allowed: false,
    });
  });

  it('agotar la compra no limita los paquetes ni los recibos', async () => {
    for (let n = 0; n <= LIFE_PURCHASE_LIMIT_PER_IP; n++) {
      await limiter.check('192.0.2.10', 'life_purchases');
    }
    expect(await limiter.check('192.0.2.10', 'life_packages')).toEqual({
      allowed: true,
    });
    expect(await limiter.check('192.0.2.10', 'life_purchase_receipt')).toEqual({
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
