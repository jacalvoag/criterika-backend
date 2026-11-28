/**
 * Criterika treats email addresses case-insensitively and trims surrounding
 * whitespace. Keep provider-specific dots and plus suffixes unchanged.
 * Validation of the HTTP input and normalized address is a separate step.
 */
export function normalizeRegistrationEmail(email: string): string {
  return email.trim().toLowerCase();
}

const atom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/i;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Shared ASCII mailbox policy; normalization does not imply verification. */
export function isRegistrationMailbox(value: string): boolean {
  const parts = value.split('@');
  if (value.length > 254 || parts.length !== 2) return false;
  const [local, domain] = parts;
  return (
    local.length <= 64 &&
    !/\s/.test(value) &&
    local.split('.').every((part) => atom.test(part)) &&
    domain.split('.').every((part) => domainLabel.test(part))
  );
}
