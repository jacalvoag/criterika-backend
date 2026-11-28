import {
  adminRefreshCookie,
  expiredAdminRefreshCookie,
  readAdminRefreshCookie,
} from './admin-session-cookie.js';

const TOKEN = 'A'.repeat(43);
const now = new Date('2026-11-28T12:00:00Z');

describe('cookie de refresh administrativo', () => {
  it('lleva los atributos de seguridad del contrato y lo que resta de la sesión', () => {
    const cookie = adminRefreshCookie(
      TOKEN,
      new Date(now.getTime() + 3600_000),
      now,
    );
    expect(cookie).toBe(
      `criterika_admin_refresh=${TOKEN}; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/admin/auth; Max-Age=3600`,
    );
  });
  it('Max-Age nunca es negativo', () => {
    expect(
      adminRefreshCookie(TOKEN, new Date(now.getTime() - 1000), now),
    ).toContain('Max-Age=0');
  });
  it('expirar usa el mismo Path', () => {
    expect(expiredAdminRefreshCookie()).toBe(
      'criterika_admin_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/admin/auth; Max-Age=0',
    );
  });
  it.each([
    [`criterika_admin_refresh=${TOKEN}`, TOKEN],
    [`otra=1; criterika_admin_refresh=${TOKEN}; z=2`, TOKEN],
  ])('lee %s', (header, expected) => {
    expect(readAdminRefreshCookie(header)).toBe(expected);
  });
  it.each([
    undefined,
    '',
    'criterika_admin_refresh=corto',
    `criterika_admin_refresh=${TOKEN}; criterika_admin_refresh=${TOKEN}`,
    `criterika_admin_refresh=${'!'.repeat(43)}`,
    `x_criterika_admin_refresh=${TOKEN}`,
    'a'.repeat(9000),
  ])('rechaza %j', (header) => {
    expect(readAdminRefreshCookie(header)).toBeNull();
  });
});
