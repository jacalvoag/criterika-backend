import { Module } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PostgresSessionManagementRepository } from './repositories/session-management.repository.js';

/** Account then session locks, followed by an ownership/expiry check after all waits. */
export class PlayerLockedSession {
  constructor(private readonly repo: PostgresSessionManagementRepository) {}
  lock(tx: PoolClient, accountId: string, sessionId: string) {
    return this.repo.lockOwned(tx, accountId, [sessionId]);
  }
  isActive(tx: PoolClient, accountId: string, sessionId: string, at: Date) {
    return this.repo.isOwnedActive(tx, accountId, sessionId, at);
  }
}

@Module({
  providers: [
    PostgresSessionManagementRepository,
    {
      provide: PlayerLockedSession,
      inject: [PostgresSessionManagementRepository],
      useFactory: (repo: PostgresSessionManagementRepository) =>
        new PlayerLockedSession(repo),
    },
  ],
  exports: [PlayerLockedSession],
})
export class PlayerLockedSessionModule {}
