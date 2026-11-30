/**
 * Policy for a password being set, in registration, recovery and the
 * authenticated change. It is not applied to login: existing passwords stay
 * valid. The same semantics run in the mobile client, so what the checklist
 * shows is what the API accepts. Never transform, trim, normalize, truncate or
 * return the secret; the caller hashes the original string with Argon2id.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export interface PasswordPolicyResult {
  length: boolean;
  uppercase: boolean;
  number: boolean;
  special: boolean;
}

/** Unicode code points, as JSON Schema counts string lengths. */
function codePoints(password: string): number {
  let length = 0;
  for (const _codePoint of password) length += 1;
  return length;
}

export function evaluatePasswordPolicy(password: string): PasswordPolicyResult {
  const length = codePoints(password);
  return {
    length: length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH,
    uppercase: /\p{Lu}/u.test(password),
    number: /\p{N}/u.test(password),
    // Not a letter, number or whitespace; spaces never count as special.
    special: /[^\p{L}\p{N}\s]/u.test(password),
  };
}

export function isPasswordPolicyValid(password: unknown): password is string {
  if (typeof password !== 'string' || password.includes('\0')) return false;
  const result = evaluatePasswordPolicy(password);
  return result.length && result.uppercase && result.number && result.special;
}
