import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { CredentialAttemptLimiter } from './credential-attempt-limiter.js';

/** Contract: the confirmation of identity of a session lasts five minutes. */
export const IDENTITY_CONFIRMATION_WINDOW_MS = 5 * 60 * 1000;

/** Identity already verified by a guard: account, session and the actor for SQL. */
export interface SessionPrincipal {
  readonly accountId: string;
  readonly sessionId: string;
  readonly actor: {
    readonly tipo: 'JUGADOR' | 'ADMINISTRADOR';
    readonly actorId: string;
  };
}

export type ReauthenticationResult =
  | { kind: 'confirmed'; confirmadaEn: string; validaHasta: string }
  | {
      kind: 'rejected';
      code: 'INVALID_CREDENTIALS' | 'AUTHENTICATION_REQUIRED' | 'RATE_LIMITED';
      retryAfterSeconds?: number;
    };

export interface SessionReauthenticationDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  identities: {
    readCredential(tx: PoolClient, accountId: string): Promise<string | null>;
    confirm(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      verifiedHash: string,
      at: Date,
      clock?: () => Date,
    ): Promise<boolean>;
  };
  passwords: { verify(password: string, encoded: string): Promise<boolean> };
  limiter: CredentialAttemptLimiter;
  clock?: () => Date;
}

const KEYS = ['contrasena'];

/** Contract ReauthenticationInput: closed object, password never truncated. */
export function parseReauthenticationInput(
  body: unknown,
): { ok: true; value: string } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== KEYS.join()
  )
    return { ok: false };
  const password = (body as Record<string, unknown>).contrasena;
  if (typeof password !== 'string' || password.includes('\0'))
    return { ok: false };
  const length = Array.from(password).length;
  return length >= 12 && length <= 128
    ? { ok: true, value: password }
    : { ok: false };
}

/** True while the confirmation of a session is inside its five-minute window. */
export function hasRecentIdentity(
  confirmedAt: Date | null | undefined,
  at: Date,
): boolean {
  if (!confirmedAt) return false;
  const elapsed = at.getTime() - confirmedAt.getTime();
  return elapsed >= 0 && elapsed < IDENTITY_CONFIRMATION_WINDOW_MS;
}

/**
 * Confirms the identity of one session by verifying the current password.
 * It grants no permission and removes no restriction of the role. The Argon2
 * check runs outside SQL locks; the credential is then compared again under
 * the account lock so a concurrent password change cannot be confirmed.
 */
export class SessionReauthentication {
  private readonly clock: () => Date;
  constructor(private readonly deps: SessionReauthenticationDependencies) {
    this.clock = deps.clock ?? (() => new Date());
  }

  async confirm(
    principal: SessionPrincipal,
    password: string,
    requestId: string,
  ): Promise<ReauthenticationResult> {
    const { accountId, sessionId } = principal;
    const wait = this.deps.limiter.retryAfterSeconds(accountId, this.clock());
    if (wait > 0)
      return {
        kind: 'rejected',
        code: 'RATE_LIMITED',
        retryAfterSeconds: wait,
      };
    const stored = await this.deps.runner.read((tx) =>
      this.deps.identities.readCredential(tx, accountId),
    );
    if (stored === null)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!(await this.deps.passwords.verify(password, stored))) {
      this.deps.limiter.fail(accountId, this.clock());
      return { kind: 'rejected', code: 'INVALID_CREDENTIALS' };
    }
    let at = this.clock();
    const confirmed = await this.deps.runner.run(
      {
        requestId,
        tipo: principal.actor.tipo,
        actorId: principal.actor.actorId,
      },
      (tx) =>
        this.deps.identities.confirm(
          tx,
          accountId,
          sessionId,
          stored,
          at,
          () => {
            at = this.clock();
            return at;
          },
        ),
    );
    if (!confirmed)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    this.deps.limiter.succeed(accountId);
    return {
      kind: 'confirmed',
      confirmadaEn: at.toISOString(),
      validaHasta: new Date(
        at.getTime() + IDENTITY_CONFIRMATION_WINDOW_MS,
      ).toISOString(),
    };
  }
}
