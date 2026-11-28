/**
 * Cookie-based administrator routes are reachable from a browser, so they
 * require an Origin from the panel allow-list and the X-CSRF-Guard header.
 * An empty allow-list rejects everything (fail closed).
 */
export function isAllowedAdminBrowserRequest(
  headers: Record<string, unknown>,
  allowedOrigins: readonly string[],
): boolean {
  const origin = headers.origin;
  const guard = headers['x-csrf-guard'];
  return (
    typeof origin === 'string' &&
    allowedOrigins.includes(origin) &&
    guard === '1'
  );
}
