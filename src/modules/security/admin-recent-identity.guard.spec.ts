import type { ExecutionContext } from '@nestjs/common';
import { AdminRecentIdentityGuard } from './admin-recent-identity.guard.js';
import { ReauthenticationRequiredError } from './recent-identity.guard.js';

vi.mock('./admin-auth.guard.js', async (original) => ({
  ...(await original<typeof import('./admin-auth.guard.js')>()),
  currentAdminFrom: (request: { admin: unknown }) => request.admin,
}));

const context = (identityConfirmedAt: Date | null) =>
  ({
    switchToHttp: () => ({
      getRequest: () => ({ admin: { identityConfirmedAt } }),
    }),
  }) as unknown as ExecutionContext;

describe('AdminRecentIdentityGuard', () => {
  afterEach(() => vi.useRealTimers());

  it('deja pasar con una confirmación de hace menos de cinco minutos', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T12:00:00Z') });
    expect(
      new AdminRecentIdentityGuard().canActivate(
        context(new Date('2026-01-01T11:55:01Z')),
      ),
    ).toBe(true);
  });

  it.each([
    ['sin confirmación', null],
    ['de exactamente cinco minutos', new Date('2026-01-01T11:55:00Z')],
    ['antigua', new Date('2026-01-01T10:00:00Z')],
    ['futura', new Date('2026-01-01T12:00:01Z')],
  ])('responde 403 REAUTHENTICATION_REQUIRED con confirmación %s', (_n, at) => {
    vi.useFakeTimers({ now: new Date('2026-01-01T12:00:00Z') });
    expect(() =>
      new AdminRecentIdentityGuard().canActivate(context(at)),
    ).toThrow(ReauthenticationRequiredError);
  });
});
