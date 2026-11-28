const MAX_FAILURES = 5;
const WINDOW_MS = 5 * 60 * 1000;
const MAX_ACCOUNTS = 10_000;

/**
 * Failed password checks on authenticated routes, per account. A stolen access
 * token must not allow guessing the password. In memory and per process: a
 * deployment with several instances needs a shared store.
 */
export class CredentialAttemptLimiter {
  private readonly entries = new Map<
    string,
    { failures: number; since: number }
  >();

  /** Seconds to wait, or 0 when another attempt is allowed. */
  retryAfterSeconds(accountId: string, at: Date): number {
    const entry = this.entries.get(accountId);
    if (!entry) return 0;
    const end = entry.since + WINDOW_MS;
    if (at.getTime() >= end) {
      this.entries.delete(accountId);
      return 0;
    }
    return entry.failures >= MAX_FAILURES
      ? Math.max(1, Math.ceil((end - at.getTime()) / 1000))
      : 0;
  }

  fail(accountId: string, at: Date): void {
    const now = at.getTime();
    const entry = this.entries.get(accountId);
    if (entry && now < entry.since + WINDOW_MS) {
      entry.failures += 1;
      return;
    }
    if (this.entries.size >= MAX_ACCOUNTS) this.evict(now);
    this.entries.set(accountId, { failures: 1, since: now });
  }

  succeed(accountId: string): void {
    this.entries.delete(accountId);
  }

  private evict(now: number): void {
    for (const [key, value] of this.entries)
      if (now >= value.since + WINDOW_MS) this.entries.delete(key);
    if (this.entries.size >= MAX_ACCOUNTS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }
}
