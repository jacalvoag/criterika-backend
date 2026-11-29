/** Absolute player session: thirty days; refresh never extends it. */
export const PLAYER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Absolute administrator session: eight hours, never extended by refresh. */
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
/**
 * Longest time a session can keep presenting a request. An idempotency mark of
 * an authenticated scope must outlive it; it is not the 30 days that sessions
 * are kept after becoming inactive (`PURGE_SESSION_RETENTION_MS`).
 */
export const MAX_SESSION_LIFETIME_MS = Math.max(
  PLAYER_SESSION_TTL_MS,
  ADMIN_SESSION_TTL_MS,
);
