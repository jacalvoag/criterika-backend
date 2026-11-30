import { isPasswordPolicyValid } from './password-policy.js';
import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { CredentialAttemptLimiter } from './credential-attempt-limiter.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';

export interface PlayerPasswordChangeInput {
  currentPassword: string;
  newPassword: string;
}

export type PlayerPasswordChangeResult =
  | { kind: 'changed' }
  | {
      kind: 'rejected';
      code:
        | 'INVALID_CREDENTIALS'
        | 'AUTHENTICATION_REQUIRED'
        | 'VALIDATION_FAILED'
        | 'STATE_CONFLICT'
        | 'RATE_LIMITED';
      retryAfterSeconds?: number;
    };

const KEYS = ['contrasenaActual', 'nuevaContrasena'];
const length = (value: string) => Array.from(value).length;
/** The current password is only compared: historical passwords stay valid. */
const validCurrent = (value: unknown): value is string =>
  typeof value === 'string' &&
  !value.includes('\0') &&
  length(value) >= 12 &&
  length(value) <= 128;

/** Contract body of PUT /me/password: closed object, no truncation. */
export function parsePlayerPasswordChangeInput(
  body: unknown,
): { ok: true; value: PlayerPasswordChangeInput } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join() !== KEYS.join()
  )
    return { ok: false };
  const { contrasenaActual, nuevaContrasena } = body as Record<string, unknown>;
  return validCurrent(contrasenaActual) &&
    isPasswordPolicyValid(nuevaContrasena)
    ? {
        ok: true,
        value: {
          currentPassword: contrasenaActual,
          newPassword: nuevaContrasena,
        },
      }
    : { ok: false };
}

export interface PlayerPasswordChangeDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  credentials: {
    findOwnedCredential(
      tx: PoolClient,
      playerId: string,
      forUpdate?: boolean,
    ): Promise<string | null>;
    changeOwned(
      tx: PoolClient,
      accountId: string,
      expectedPasswordHash: string,
      newPasswordHash: string,
      clock?: () => Date,
    ): Promise<'changed' | 'credential_conflict' | 'unavailable'>;
  };
  sessions: {
    findActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      role: 'JUGADOR',
      at: Date,
    ): Promise<unknown>;
  };
  passwords: {
    verify(password: string, encoded: string): Promise<boolean>;
    hash(password: string): Promise<string>;
  };
  limiter: CredentialAttemptLimiter;
  clock?: () => Date;
}

/**
 * Changes the password of the authenticated player. Both Argon2 operations run
 * before any SQL lock; under the account lock the credential that was verified
 * must still be the stored one. Every session, including this one, is revoked
 * by the repository in the same transaction.
 */
export class PlayerPasswordChangeService {
  private readonly clock: () => Date;
  constructor(private readonly deps: PlayerPasswordChangeDependencies) {
    this.clock = deps.clock ?? (() => new Date());
  }

  async change(
    player: VerifiedPlayer,
    input: PlayerPasswordChangeInput,
    requestId: string,
  ): Promise<PlayerPasswordChangeResult> {
    const { accountId, sessionId } = player;
    const wait = this.deps.limiter.retryAfterSeconds(accountId, this.clock());
    if (wait > 0)
      return {
        kind: 'rejected',
        code: 'RATE_LIMITED',
        retryAfterSeconds: wait,
      };
    const stored = await this.deps.runner.read((tx) =>
      this.deps.credentials.findOwnedCredential(tx, accountId),
    );
    if (stored === null)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!(await this.deps.passwords.verify(input.currentPassword, stored))) {
      this.deps.limiter.fail(accountId, this.clock());
      return { kind: 'rejected', code: 'INVALID_CREDENTIALS' };
    }
    this.deps.limiter.succeed(accountId);
    // Two hashes of one password differ by salt: reuse is decided on plaintext.
    if (input.newPassword === input.currentPassword)
      return { kind: 'rejected', code: 'VALIDATION_FAILED' };
    const next = await this.deps.passwords.hash(input.newPassword);
    return this.deps.runner.run(
      { requestId, tipo: 'JUGADOR', actorId: accountId },
      async (tx): Promise<PlayerPasswordChangeResult> => {
        // Serialize with revocations before checking the session, not after.
        const current = await this.deps.credentials.findOwnedCredential(
          tx,
          accountId,
          true,
        );
        if (current === null)
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        if (current !== stored)
          return { kind: 'rejected', code: 'STATE_CONFLICT' };
        const active = await this.deps.sessions.findActive(
          tx,
          accountId,
          sessionId,
          'JUGADOR',
          this.clock(),
        );
        if (!active)
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        const outcome = await this.deps.credentials.changeOwned(
          tx,
          accountId,
          stored,
          next,
          this.clock,
        );
        if (outcome === 'changed') return { kind: 'changed' };
        return {
          kind: 'rejected',
          code:
            outcome === 'credential_conflict'
              ? 'STATE_CONFLICT'
              : 'AUTHENTICATION_REQUIRED',
        };
      },
    );
  }
}
