export const ADMIN_REFRESH_COOKIE = 'criterika_admin_refresh';
export const ADMIN_COOKIE_PATH = '/api/v1/admin/auth';

/** Cookie of the administrator refresh secret: HttpOnly, Secure, SameSite=Strict, Max-Age = what remains of the session. */
export function adminRefreshCookie(
  refreshToken: string,
  sessionExpiresAt: Date,
  now: Date,
): string {
  const seconds = Math.max(
    0,
    Math.floor((sessionExpiresAt.getTime() - now.getTime()) / 1000),
  );
  return `${ADMIN_REFRESH_COOKIE}=${refreshToken}; HttpOnly; Secure; SameSite=Strict; Path=${ADMIN_COOKIE_PATH}; Max-Age=${seconds}`;
}

/** Expires the cookie with the same Path so the browser removes it. */
export function expiredAdminRefreshCookie(): string {
  return `${ADMIN_REFRESH_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=${ADMIN_COOKIE_PATH}; Max-Age=0`;
}

/** Reads the refresh secret from a raw Cookie header; exactly one occurrence is accepted. */
export function readAdminRefreshCookie(header: unknown): string | null {
  if (typeof header !== 'string' || header.length > 8192) return null;
  const values = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(ADMIN_REFRESH_COOKIE + '='))
    .map((part) => part.slice(ADMIN_REFRESH_COOKIE.length + 1));
  return values.length === 1 && /^[A-Za-z0-9_-]{32,4096}$/.test(values[0])
    ? values[0]
    : null;
}

/** Splits the refresh secret out of an AdminSession body: JSON without it, cookie with it. */
export function splitAdminSession(
  body: unknown,
  now: Date,
): { session: Record<string, unknown>; cookie: string } {
  const { refreshToken, ...session } = body as {
    refreshToken: string;
    sessionExpiresAt: string;
  };
  return {
    session,
    cookie: adminRefreshCookie(
      refreshToken,
      new Date(session.sessionExpiresAt),
      now,
    ),
  };
}
