import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  RateLimitedError,
  RegistrationRateLimitGuard,
  RegistrationRateLimited,
} from './registration-rate-limit.guard.js';

class Handlers {
  @RegistrationRateLimited('acceptance_list')
  limited(this: void) {}
  unmarked(this: void) {}
}
const context = (handler: () => void, ip: string | undefined) =>
  ({
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ ip }) }),
  }) as unknown as ExecutionContext;

describe('RegistrationRateLimitGuard', () => {
  const check = vi.fn();
  const guard = () =>
    new RegistrationRateLimitGuard(new Reflector(), { check });
  beforeEach(() => check.mockReset().mockResolvedValue({ allowed: true }));

  it('cuenta por dirección y operación declarada', async () => {
    expect(
      await guard().canActivate(
        context(Handlers.prototype.limited, '192.0.2.1'),
      ),
    ).toBe(true);
    expect(check).toHaveBeenCalledWith('192.0.2.1', 'acceptance_list');
  });
  it('al superar el límite lanza RateLimitedError con la espera', async () => {
    check.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    await expect(
      guard().canActivate(context(Handlers.prototype.limited, '192.0.2.1')),
    ).rejects.toMatchObject({ retryAfterSeconds: 42 });
    await expect(
      guard().canActivate(context(Handlers.prototype.limited, '192.0.2.1')),
    ).rejects.toBeInstanceOf(RateLimitedError);
  });
  it.each([0, -1, 1.5, 86401, Number.NaN])(
    'una espera inválida (%s) falla cerrada',
    async (retryAfterSeconds) => {
      check.mockResolvedValue({ allowed: false, retryAfterSeconds });
      await expect(
        guard().canActivate(context(Handlers.prototype.limited, '192.0.2.1')),
      ).rejects.toBeInstanceOf(RangeError);
    },
  );
  it('sin operación declarada o sin dirección válida falla cerrada', async () => {
    await expect(
      guard().canActivate(context(Handlers.prototype.unmarked, '192.0.2.1')),
    ).rejects.toThrow();
    await expect(
      guard().canActivate(context(Handlers.prototype.limited, undefined)),
    ).rejects.toThrow();
    await expect(
      guard().canActivate(context(Handlers.prototype.limited, 'no-ip')),
    ).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
  });
});
