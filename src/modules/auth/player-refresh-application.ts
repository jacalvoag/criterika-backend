import type { PoolClient } from 'pg';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
} from './idempotent-auth-response.js';
import {
  parsePlayerRefreshInput,
  type PlayerRefreshResult,
} from './player-refresh.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

export const PLAYER_REFRESH_ROUTE = '/api/v1/auth/refresh';

export interface PlayerRefreshApplicationDependencies {
  refresh: {
    refresh(
      tx: PoolClient,
      refreshToken: string,
      at: Date,
      clock?: () => Date,
    ): Promise<PlayerRefreshResult>;
  };
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  unitOfWork: IdempotentUnitOfWork;
}

/** POST /auth/refresh. The fingerprint binds the token without storing it. */
export class PlayerRefreshApplication {
  constructor(
    private readonly dependencies: PlayerRefreshApplicationDependencies,
  ) {}

  async refresh(body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsed = parsePlayerRefreshInput(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = { key: parsedKey.value, route: PLAYER_REFRESH_ROUTE };
    const fingerprint = this.dependencies.idempotency.fingerprint(intention, {
      refreshToken: parsed.value.refreshToken,
    });
    const result = await this.dependencies.unitOfWork.execute(
      intention,
      fingerprint,
      async (tx, clock) => {
        const outcome = await this.dependencies.refresh.refresh(
          tx,
          parsed.value.refreshToken,
          clock(),
          clock,
        );
        if (outcome.kind === 'rejected') return reject(outcome.code);
        return {
          status: 200,
          body: outcome.value,
          sessionBinding: {
            accountId: outcome.accountId,
            sessionId: outcome.sessionId,
          },
        };
      },
      undefined,
      requestId,
    );
    return recoverUnitOfWork(result);
  }
}
