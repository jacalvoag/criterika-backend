import type { PoolClient } from 'pg';
import {
  AdministrativeReadForbiddenError,
  requireAdministrativeRead,
} from '../../database/administrative-read.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';
import type { SessionIdentity } from './repositories/session-access.repository.js';

export interface ActiveSessionLookup {
  findActive(
    tx: PoolClient,
    accountId: string,
    sessionId: string,
    role: SessionIdentity['rol'],
    at: Date,
  ): Promise<SessionIdentity | null>;
}

/**
 * Inside the administrative transaction: lock and validate the account
 * (it may wait for a concurrent change), then read a fresh instant and check
 * the requesting session. False means the caller must answer 401 and must not
 * read anything else.
 */
export async function administratorStillAuthorized(
  tx: PoolClient,
  admin: VerifiedAdmin,
  sessions: ActiveSessionLookup,
  clock: () => Date = () => new Date(),
): Promise<boolean> {
  try {
    await requireAdministrativeRead(tx);
  } catch (error) {
    if (error instanceof AdministrativeReadForbiddenError) return false;
    throw error;
  }
  return (
    (await sessions.findActive(
      tx,
      admin.accountId,
      admin.sessionId,
      'ADMINISTRADOR',
      clock(),
    )) !== null
  );
}
