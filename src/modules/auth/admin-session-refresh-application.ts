import type { PoolClient } from 'pg';
import type { AdminRefreshResult } from './admin-session-refresh.js';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
} from './idempotent-auth-response.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

export const ADMIN_REFRESH_ROUTE = '/api/v1/admin/auth/refresh';

export interface AdminRefreshApplicationDependencies {
  refresh: {
    refresh(
      tx: PoolClient,
      refreshToken: string,
      at: Date,
      clock?: () => Date,
    ): Promise<AdminRefreshResult>;
  };
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  unitOfWork: IdempotentUnitOfWork;
}

/** POST /admin/auth/refresh. The cookie value is already shape-checked by the controller. */
export class AdminRefreshApplication {
  constructor(private readonly d: AdminRefreshApplicationDependencies) {}

  async refresh(refreshToken: string, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const intention = { key: parsedKey.value, route: ADMIN_REFRESH_ROUTE };
    const fingerprint = this.d.idempotency.fingerprint(intention, {
      refreshToken,
    });
    const result = await this.d.unitOfWork.execute(
      intention,
      fingerprint,
      async (tx, clock) => {
        const outcome = await this.d.refresh.refresh(
          tx,
          refreshToken,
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
