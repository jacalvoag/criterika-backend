/** Same operation names as the accounts access capability. */
export type PlayerOperation = 'NEW_ATTEMPT' | 'ONGOING_ATTEMPT' | 'PURCHASE';

export interface CurrentDocumentFlag {
  id: string;
  requiresAcceptance: boolean;
}
export interface CurrentLegalFlags {
  terms: CurrentDocumentFlag;
  privacy: CurrentDocumentFlag;
}
export interface AcceptedVersions {
  terminosVersionId: string;
  avisoVersionId: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * A current document that requires acceptance must be the one the player last
 * accepted. A current EDITORIAL version (no acceptance required) does not
 * create a pending acceptance by itself.
 */
export function isAcceptancePending(
  current: CurrentLegalFlags,
  latest: AcceptedVersions | null,
): boolean {
  if (!latest) return true;
  return (
    (current.terms.requiresAcceptance &&
      !same(current.terms.id, latest.terminosVersionId)) ||
    (current.privacy.requiresAcceptance &&
      !same(current.privacy.id, latest.avisoVersionId))
  );
}

export type AcceptanceAccessDecision =
  { ok: true } | { ok: false; reason: 'ACCEPTANCE_REQUIRED' };

/** A pending acceptance blocks only new attempts and purchases, never ongoing attempts. */
export function decideAcceptanceAccess(
  pending: boolean,
  operation: PlayerOperation,
): AcceptanceAccessDecision {
  return pending && operation !== 'ONGOING_ATTEMPT'
    ? { ok: false, reason: 'ACCEPTANCE_REQUIRED' }
    : { ok: true };
}
