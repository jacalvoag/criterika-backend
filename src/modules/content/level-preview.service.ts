import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { PlayerAccountAccessService } from '../accounts/player-account-access.service.js';
import type { PlayerLivesReader } from '../economy/player-lives-reader.module.js';
import type { PlayerActiveAttemptReader } from '../gameplay/player-active-attempt.module.js';
import type { PlayerAcceptanceAccessService } from '../legal/player-acceptance-access.service.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import { buildLearningPath } from './learning-path.js';
import { projectLevelPreview } from './level-preview.js';
import type {
  PlayerLearningPathReader,
  PlayerLevelPreviewReader,
} from './player-learning-path.module.js';

export interface LevelPreviewDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  sessions: Pick<PostgresSessionManagementRepository, 'isOwnedActive'>;
  path: Pick<PlayerLearningPathReader, 'findForPlayer'>;
  levels: Pick<PlayerLevelPreviewReader, 'find'>;
  lives: Pick<PlayerLivesReader, 'find'>;
  attempts: Pick<PlayerActiveAttemptReader, 'find'>;
  accounts: Pick<PlayerAccountAccessService, 'status'>;
  legal: Pick<PlayerAcceptanceAccessService, 'pending'>;
  clock?: () => Date;
}

/** All facts, including the session recheck, share a single read-only snapshot. */
export class LevelPreviewService {
  constructor(private readonly d: LevelPreviewDependencies) {}

  get(player: VerifiedPlayer, levelId: string) {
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
      const row = await this.d.levels.find(tx, levelId);
      if (!row)
        return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' } as const;
      const path = buildLearningPath(
        await this.d.path.findForPlayer(tx, player.accountId),
      );
      if (!path.ok)
        throw new PersistenceInvariantError('Camino inconsistente.');
      const unit = path.items.find((item) => item.id === row.unidadId);
      const level = unit?.niveles.find((item) => item.id === row.nivelId);
      if (!level)
        throw new PersistenceInvariantError('Nivel ausente del camino.');
      const state = await this.d.lives.find(tx, player.accountId);
      const active = await this.d.attempts.find(tx, player.accountId);
      const status = await this.d.accounts.status(tx, player.accountId, now);
      const legal = await this.d.legal.pending(tx, player.accountId);
      if (!state || !status)
        throw new PersistenceInvariantError('Estado del jugador incompleto.');
      if (!legal.ok) return { kind: 'rejected', code: legal.reason } as const;
      return {
        kind: 'preview',
        preview: projectLevelPreview({
          row,
          level,
          state,
          active,
          status,
          acceptancePending: legal.pending,
          now,
        }),
      } as const;
    });
  }
}
