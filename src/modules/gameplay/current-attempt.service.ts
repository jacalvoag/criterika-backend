import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { PlayerLevelPreviewReader } from '../content/player-learning-path.module.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import { resolveAttemptHeartbeat } from './attempt-heartbeat.js';
import { projectAttempt } from './attempt-view.js';
import type { PlayerActiveAttemptReader } from './player-active-attempt.module.js';

export interface CurrentAttemptDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  sessions: Pick<PostgresSessionManagementRepository, 'isOwnedActive'>;
  attempts: Pick<
    PlayerActiveAttemptReader,
    'find' | 'activities' | 'executionId'
  >;
  levels: Pick<PlayerLevelPreviewReader, 'hasFirstApproval'>;
  clock?: () => Date;
}

/** Read only: a timed-out attempt is not offered for resumption or changed here. */
export class CurrentAttemptService {
  constructor(private readonly d: CurrentAttemptDependencies) {}
  get(player: VerifiedPlayer) {
    return this.d.runner.read(async (tx) => {
      const now = (this.d.clock ?? (() => new Date()))();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
        throw new PersistenceInvariantError('Reloj inválido.');
      if (
        !(await this.d.sessions.isOwnedActive(
          tx,
          player.accountId,
          player.sessionId,
          now,
        ))
      )
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const attempt = await this.d.attempts.find(tx, player.accountId);
      if (!attempt) return { kind: 'current', intento: null } as const;
      const heartbeat = resolveAttemptHeartbeat(attempt, now);
      if (!heartbeat.ok) return { kind: 'current', intento: null } as const;
      const rows = await this.d.attempts.activities(tx, attempt.id);
      const executionId = await this.d.attempts.executionId(tx, attempt.id);
      const approved = await this.d.levels.hasFirstApproval(
        tx,
        player.accountId,
        attempt.nivelId,
      );
      return {
        kind: 'current',
        intento: projectAttempt(attempt, rows, executionId, approved, null),
      } as const;
    });
  }
}
