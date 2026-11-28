import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import {
  parsePlayerLoginInput,
  type PlayerLoginResult,
} from './player-login.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

export const PLAYER_LOGIN_ROUTE = '/api/v1/auth/sessions';

interface Intention {
  key: string;
  route: string;
}
interface OperationResponse {
  status: number;
  body: JsonValue;
  sessionBinding?: { accountId: string; sessionId: string };
}
type UnitOfWorkResult =
  | { kind: 'EXECUTED' | 'REPLAY'; status: number; body: JsonValue }
  | { kind: 'MISMATCH' | 'IN_PROGRESS' | 'EXPIRED' | 'REPLAY_DENIED' };

export interface PlayerLoginApplicationDependencies {
  login: {
    login(
      tx: PoolClient,
      input: { email: string; password: string },
      at: Date,
    ): Promise<PlayerLoginResult>;
  };
  idempotency: { fingerprint(intention: Intention, body: unknown): Buffer };
  unitOfWork: {
    execute(
      intention: Intention,
      fingerprint: Buffer,
      work: (tx: PoolClient, clock: () => Date) => Promise<OperationResponse>,
      clock?: () => Date,
      requestId?: string,
    ): Promise<UnitOfWorkResult>;
  };
}

type Failure =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'VALIDATION_FAILED'
  | 'INVALID_CREDENTIALS'
  | 'LEGAL_CONFIGURATION_MISSING'
  | 'STATE_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'OPERATION_FORBIDDEN';

const statuses: Record<Failure, number> = {
  INVALID_REQUEST: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  VALIDATION_FAILED: 422,
  INVALID_CREDENTIALS: 401,
  LEGAL_CONFIGURATION_MISSING: 503,
  STATE_CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  OPERATION_FORBIDDEN: 403,
};

const reject = (code: Failure): OperationResponse => ({
  status: statuses[code],
  body: { code },
});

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
    if (result.kind === 'EXECUTED' || result.kind === 'REPLAY')
      return {
        status: result.status,
        body: result.body,
        replayed: result.kind === 'REPLAY',
      };
    const code: Record<
      'MISMATCH' | 'IN_PROGRESS' | 'EXPIRED' | 'REPLAY_DENIED',
      Failure
    > = {
      MISMATCH: 'IDEMPOTENCY_KEY_REUSED',
      IN_PROGRESS: 'REQUEST_IN_PROGRESS',
      EXPIRED: 'STATE_CONFLICT',
      REPLAY_DENIED: 'OPERATION_FORBIDDEN',
    };
    return { ...reject(code[result.kind]), replayed: false };
  }
}
