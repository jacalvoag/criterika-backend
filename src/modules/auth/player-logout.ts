import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { VerifiedSession } from '../security/session-principal.js';

export interface PlayerLogoutDependencies {
  runner: {
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  sessions: {
    revokeOwned(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      clock?: () => Date,
    ): Promise<boolean>;
  };
  clock?: () => Date;
}

/**
 * Revokes (player or administrator) only the session named by the verified access token, never the
 * account's other sessions. Revoking is idempotent: an already revoked
 * session (a concurrent logout) is still a successful logout.
 */
export class PlayerLogoutService {
  constructor(private readonly dependencies: PlayerLogoutDependencies) {}

  async logout(session: VerifiedSession, requestId: string): Promise<void> {
    const clock = this.dependencies.clock ?? (() => new Date());
    await this.dependencies.runner.run(
      { requestId, tipo: session.actor.tipo, actorId: session.actor.actorId },
      async (tx) => {
        const at = clock();
        await this.dependencies.sessions.revokeOwned(
          tx,
          session.accountId,
          session.sessionId,
          () => at,
        );
      },
    );
  }
}
