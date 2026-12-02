import type { PoolClient } from 'pg';
import { PersonalExport } from '../../operations/privacy/personal-export.js';
import type { PrivateObjectReader } from '../../operations/privacy/personal-export.js';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';

export type PersonalExportRejection =
  | 'AUTHENTICATION_REQUIRED'
  | 'REAUTHENTICATION_REQUIRED'
  | 'SERVICE_UNAVAILABLE';

export type PersonalExportResult =
  | { kind: 'exported'; at: Date; data: Record<string, unknown> }
  | { kind: 'rejected'; code: PersonalExportRejection };

export interface PlayerPersonalExportDependencies {
  runner: TransactionRunner;
  management: {
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
    hasRecentConfirmation(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  objects: PrivateObjectReader | null;
  clock?: () => Date;
}

/** Without private storage an export fails only when it has an object to read. */
const UNAVAILABLE_OBJECTS: PrivateObjectReader = {
  read: () => Promise.reject(new Error('PRIVATE_OBJECTS_UNAVAILABLE')),
};

/**
 * GET /me/privacy/export. The report is built by the same generator the
 * operator uses for an access request, delivered directly and never stored.
 * The session is valid and its identity was confirmed in the last five
 * minutes both before the data is read and after the private objects were
 * read, so a revocation during the wait leaves nothing delivered.
 */
export class PlayerPersonalExportService {
  constructor(private readonly d: PlayerPersonalExportDependencies) {}

  async export(
    player: VerifiedPlayer,
    requestId: string,
  ): Promise<PersonalExportResult> {
    const clock = this.d.clock ?? (() => new Date());
    try {
      return await new PersonalExport(
        this.d.runner,
        this.d.objects ?? UNAVAILABLE_OBJECTS,
      ).ofOwner(
        player.accountId,
        requestId,
        async (tx, at) => {
          if (
            !(await this.d.management.isOwnedActive(
              tx,
              player.accountId,
              player.sessionId,
              at,
            ))
          )
            return 'AUTHENTICATION_REQUIRED';
          return (await this.d.management.hasRecentConfirmation(
            tx,
            player.accountId,
            player.sessionId,
            at,
          ))
            ? 'OK'
            : 'REAUTHENTICATION_REQUIRED';
        },
        clock,
      );
    } catch {
      return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
    }
  }
}
