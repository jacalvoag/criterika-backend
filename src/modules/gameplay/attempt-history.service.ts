import { timingSafeEqual } from 'node:crypto';
import type { IdempotencyStore } from '../../database/idempotency-store.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { PlayerLockedSession } from '../security/player-locked-session.module.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { readAttemptView } from './attempt-view.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';
import type { PostgresAttemptHistoryRepository } from './repositories/attempt-history.repository.js';
import type { AttemptStatus } from './attempt-heartbeat.types.js';

export interface HistoryFilters {
  estado?: AttemptStatus;
  nivelId?: string;
}
interface HistoryQuery extends HistoryFilters {
  cursor?: string;
  limit: number;
}

export class AttemptHistoryService {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly sessions: PlayerLockedSession,
    private readonly game: GameplayRepository,
    private readonly history: PostgresAttemptHistoryRepository,
    private readonly signatures: IdempotencyStore,
  ) {}

  detail(player: VerifiedPlayer, id: string) {
    return this.runner.read(async (tx) => {
      if (
        !(await this.sessions.isActive(
          tx,
          player.accountId,
          player.sessionId,
          new Date(),
        ))
      )
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const attempt = await this.game.findOwnAttempt(tx, player.accountId, id);
      if (!attempt)
        return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' } as const;
      return {
        kind: 'ok',
        view: await readAttemptView(tx, this.game, attempt),
      } as const;
    });
  }

  list(player: VerifiedPlayer, query: HistoryQuery) {
    return this.runner.read(async (tx) => {
      if (
        !(await this.sessions.isActive(
          tx,
          player.accountId,
          player.sessionId,
          new Date(),
        ))
      )
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const filters = { estado: query.estado, nivelId: query.nivelId };
      let after: { attemptId: string } | undefined;
      if (query.cursor !== undefined) {
        const token =
          /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/.exec(
            query.cursor,
          );
        if (!token)
          return { kind: 'rejected', code: 'INVALID_CURSOR' } as const;
        const [, attemptId, signature] = token;
        const expected = this.signature(player.accountId, attemptId, filters);
        const supplied = Buffer.from(signature, 'base64url');
        if (
          supplied.toString('base64url') !== signature ||
          supplied.length !== expected.length ||
          !timingSafeEqual(supplied, expected) ||
          !(await this.game.findOwnAttempt(tx, player.accountId, attemptId))
        )
          return { kind: 'rejected', code: 'INVALID_CURSOR' } as const;
        after = { attemptId };
      }
      const page = await this.history.listOwned(
        tx,
        player.accountId,
        query.limit,
        after,
        filters,
      );
      const items = [];
      for (const item of page.items) {
        const row = await this.game.findOwnAttempt(
          tx,
          player.accountId,
          item.id,
        );
        if (!row)
          throw new PersistenceInvariantError(
            'Intento ausente de su historial.',
          );
        items.push(await readAttemptView(tx, this.game, row));
      }
      const anchor = page.nextPosition?.attemptId;
      const nextCursor = anchor
        ? anchor +
          '.' +
          this.signature(player.accountId, anchor, filters).toString(
            'base64url',
          )
        : null;
      return { kind: 'ok', view: { items, nextCursor } } as const;
    });
  }

  private signature(player: string, attempt: string, filters: HistoryFilters) {
    return this.signatures.fingerprint(
      {
        cuentaId: player,
        sesionId: player,
        metodo: 'POST',
        ruta: 'cursor:attempt-history:v1',
      },
      [attempt, filters.estado ?? null, filters.nivelId ?? null],
    );
  }
}
