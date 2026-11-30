/**
 * Limits of the six-digit recovery code. One source for the service, the
 * repository, the mail and the documentation.
 */
/** Lifetime of a code from issuance. */
export const RECOVERY_CODE_TTL_MS = 10 * 60 * 1000;
/** A new code for the same account cannot be issued earlier. */
export const RECOVERY_REISSUE_INTERVAL_MS = 60 * 1000;
/** Wrong attempts a single code tolerates before it is invalidated. */
export const RECOVERY_CODE_MAX_FAILURES = 5;
/**
 * Codes that one account can receive per rolling hour. Together with the
 * failure limit it bounds the guesses a rotation of challenges can obtain
 * (5 codes x 5 failures = 25 per hour against 1,000,000 possible codes).
 */
export const RECOVERY_MAX_ISSUES_PER_HOUR = 5;
export const RECOVERY_ISSUE_WINDOW_MS = 60 * 60 * 1000;
