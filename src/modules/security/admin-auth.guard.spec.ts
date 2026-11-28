import { Reflector } from '@nestjs/core';
import {
  AdminOperationForbiddenError,
  AdminPermissionGuard,
  RequireAdminPermission,
} from './admin-auth.guard.js';
import { AdminAuthGuard } from './admin-auth.guard.js';
import { PlayerAuthenticationRequiredError } from './player-auth.guard.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';

const ADMIN: VerifiedAdmin = {
  accountId: 'a',
  sessionId: 's',
  actor: { tipo: 'ADMINISTRADOR', actorId: 'a' },
  identityConfirmedAt: null,
  permissions: ['AUTH_ADMIN'],
};
function context(
  request: Record<string, unknown>,
  handler: object,
  response = { setHeader: vi.fn() },
) {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
    getHandler: () => handler,
    getClass: () => class {},
  } as never;
}

describe('AdminAuthGuard', () => {
  it('con token invalido: 401 con WWW-Authenticate', async () => {
    const guard = new AdminAuthGuard({
      verify: async () => ({ ok: false, code: 'AUTHENTICATION_REQUIRED' }),
    } as never);
    const response = { setHeader: vi.fn() };
    await expect(
      guard.canActivate(context({ headers: {} }, {}, response)),
    ).rejects.toBeInstanceOf(PlayerAuthenticationRequiredError);
    expect(response.setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      'Bearer',
    );
  });
  it('con token valido publica al administrador', async () => {
    const guard = new AdminAuthGuard({
      verify: async () => ({ ok: true, admin: ADMIN }),
    } as never);
    const request: Record<string, unknown> = {
      headers: { authorization: 'Bearer x' },
    };
    expect(await guard.canActivate(context(request, {}))).toBe(true);
  });
});

describe('AdminPermissionGuard y RequireAdminPermission', () => {
  const reflector = new Reflector();
  async function authenticated(permissions: VerifiedAdmin['permissions']) {
    const guard = new AdminAuthGuard({
      verify: async () => ({ ok: true, admin: { ...ADMIN, permissions } }),
    } as never);
    const request: Record<string, unknown> = { headers: {} };
    class Probe {
      @RequireAdminPermission('ADMIN_MANAGE')
      protected(): void {}
      open(): void {}
    }
    const handler = Probe.prototype.protected;
    await guard.canActivate(context(request, handler));
    return { request, handler, open: Probe.prototype.open };
  }
  it('permite si el administrador tiene el permiso de la ruta', async () => {
    const { request, handler } = await authenticated(['ADMIN_MANAGE']);
    expect(
      new AdminPermissionGuard(reflector).canActivate(
        context(request, handler),
      ),
    ).toBe(true);
  });
  it('deniega con 403 si falta el permiso', async () => {
    const { request, handler } = await authenticated(['AUTH_ADMIN']);
    expect(() =>
      new AdminPermissionGuard(reflector).canActivate(
        context(request, handler),
      ),
    ).toThrow(AdminOperationForbiddenError);
  });
  it('una ruta sin permiso declarado se cierra', async () => {
    const { request, open } = await authenticated(['ADMIN_MANAGE']);
    expect(() =>
      new AdminPermissionGuard(reflector).canActivate(context(request, open)),
    ).toThrow(AdminOperationForbiddenError);
  });
  it('sin AdminAuthGuard previo, 401', () => {
    expect(() =>
      new AdminPermissionGuard(reflector).canActivate(context({}, {})),
    ).toThrow(PlayerAuthenticationRequiredError);
  });
});
