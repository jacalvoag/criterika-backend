import type { PoolClient } from 'pg';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
} from './idempotent-auth-response.js';
import {
  parsePlayerLoginInput,
  type PlayerLoginResult,
} from './player-login.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

export const PLAYER_LOGIN_ROUTE = '/api/v1/auth/sessions';

export interface PlayerLoginApplicationDependencies {
  login: {
    login(
      tx: PoolClient,
      input: { email: string; password: string },
      at: Date,
      clock?: () => Date,
    ): Promise<PlayerLoginResult>;
  };
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  unitOfWork: IdempotentUnitOfWork;
}

/** POST /auth/sessions for players. An expired key is never a new login. */
export class PlayerLoginApplication {
  constructor(
    private readonly dependencies: PlayerLoginApplicationDependencies,
  ) {}

  async login(body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsed = parsePlayerLoginInput(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = { key: parsedKey.value, route: PLAYER_LOGIN_ROUTE };
    // The fingerprint binds the credentials without storing them.
    const fingerprint = this.dependencies.idempotency.fingerprint(intention, {
      correo: parsed.value.email,
      contrasena: parsed.value.password,
    });
    const result = await this.dependencies.unitOfWork.execute(
      intention,
      fingerprint,
      async (tx, clock) => {
        const outcome = await this.dependencies.login.login(
          tx,
          parsed.value,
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
