import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import {
  playerTransactionContext,
  type VerifiedPlayer,
} from '../security/player-session-verifier.js';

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
 * Revokes only the session named by the verified access token, never the
 * account's other sessions. Revoking is idempotent: an already revoked
 * session (a concurrent logout) is still a successful logout.
 */
export class PlayerLogoutService {
  constructor(private readonly dependencies: PlayerLogoutDependencies) {}

  async logout(player: VerifiedPlayer, requestId: string): Promise<void> {
    const clock = this.dependencies.clock ?? (() => new Date());
    await this.dependencies.runner.run(
      playerTransactionContext(player, requestId),
      async (tx) => {
        const at = clock();
        await this.dependencies.sessions.revokeOwned(
          tx,
          player.accountId,
          player.sessionId,
          () => at,
        );
      },
    );
  }
}
