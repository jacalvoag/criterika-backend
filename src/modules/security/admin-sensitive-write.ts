import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import { hasRecentIdentity } from '../auth/session-reauthentication.js';
import type { AdminWriteExecutor } from './admin-write-executor.js';
import type { VerifiedAdmin } from './admin-session-verifier.js';
import {
  runAdminWrite,
  type AdminSaved,
  type WriteOutcome,
} from './admin-write-service.js';

export interface IdentityConfirmationReader {
  identityConfirmedAt(tx: PoolClient, sessionId: string): Promise<Date | null>;
}

export interface SensitiveWriteSpec<T> {
  method: 'POST';
  route: string;
  key: string;
  requestId: string;
  motivo: string;
  fingerprint: unknown;
  status: 200 | 201 | 202;
  /**
   * `recheck` gives a new instant, or null once the confirmation of identity
   * is no longer recent: call it after every wait (a lock) of the operation.
   */
  run: (
    tx: PoolClient,
    at: Date,
    recheck: () => Promise<Date | null>,
  ) => Promise<WriteOutcome<T>>;
}

/**
 * An administrative write that demands a confirmation of identity within the
 * last five minutes. The executor evaluates the policy after claiming the key
 * (so a replay is covered) and again before confirming; the operation reads
 * it once more after its own locks. A failure rolls everything back.
 */
export function runSensitiveAdminWrite<T>(
  executor: AdminWriteExecutor,
  admin: VerifiedAdmin,
  deps: { identity: IdentityConfirmationReader; clock: () => Date },
  spec: SensitiveWriteSpec<T>,
): Promise<AdminSaved<T>> {
  const confirmed = (tx: PoolClient) =>
    deps.identity.identityConfirmedAt(tx, admin.sessionId);
  return runAdminWrite<T, T>(executor, admin, {
    method: spec.method,
    route: spec.route,
    key: spec.key,
    requestId: spec.requestId,
    motivo: spec.motivo,
    fingerprint: spec.fingerprint,
    status: spec.status,
    recentIdentity: async (tx, clock) => {
      const at = await confirmed(tx);
      return hasRecentIdentity(at, clock());
    },
    run: async (tx) => {
      const recheck = async (): Promise<Date | null> => {
        const stored = await confirmed(tx);
        const at = deps.clock();
        return hasRecentIdentity(stored, at) ? at : null;
      };
      const at = await recheck();
      if (!at) return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
      return spec.run(tx, at, recheck);
    },
    project: (value) => value as unknown as JsonValue,
  });
}
