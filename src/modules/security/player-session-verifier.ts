import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { SessionIdentity } from './repositories/session-access.repository.js';
import {
  verifyPlayerAccessToken,
  type PlayerAccessTokenKey,
  type PlayerAccessTokenRejection,
} from './player-access-token.js';

export const PLAYER_ACCESS_TOKEN_KEY = Symbol('PLAYER_ACCESS_TOKEN_KEY');

/** Identity verified by signature, claims and an active session lookup. */
export interface VerifiedPlayer {
  readonly accountId: string;
  readonly sessionId: string;
  readonly actor: { readonly tipo: 'JUGADOR'; readonly actorId: string };
  /** Last confirmation of identity of this session, if any; see hasRecentIdentity. */
  readonly identityConfirmedAt: Date | null;
}

/** Trusted context for TransactionRunner.run; requestId comes from correlation. */
export function playerTransactionContext(
  player: VerifiedPlayer,
  requestId: string,
): TransactionContext {
  return { requestId, tipo: 'JUGADOR', actorId: player.accountId };
}

export type PlayerSessionRejection =
  PlayerAccessTokenRejection | 'MISSING_CREDENTIALS' | 'SESSION_INACTIVE';

/**
 * Public error code. The contract does not say when SESSION_EXPIRED or
 * SESSION_REVOKED replace AUTHENTICATION_REQUIRED for access tokens, and the
 * session lookup cannot tell revoked from expired, so every rejection maps here.
 */
export const PLAYER_AUTHENTICATION_ERROR_CODE = 'AUTHENTICATION_REQUIRED';

export type PlayerSessionResult =
  | { ok: true; player: VerifiedPlayer }
  | {
      ok: false;
      reason: PlayerSessionRejection;
      code: typeof PLAYER_AUTHENTICATION_ERROR_CODE;
    };

interface SessionReader {
  read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
}
interface ActiveSessionLookup {
  findActive(
    tx: PoolClient,
    accountId: string,
    sessionId: string,
    role: SessionIdentity['rol'],
    at: Date,
  ): Promise<SessionIdentity | null>;
}

const reject = (reason: PlayerSessionRejection): PlayerSessionResult => ({
  ok: false,
  reason,
  code: PLAYER_AUTHENTICATION_ERROR_CODE,
});

/** Extracts the bearer credential; any other shape is treated as missing. */
export function bearerToken(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match ? match[1] : null;
}

export class PlayerSessionVerifier {
  constructor(
    private readonly key: PlayerAccessTokenKey,
    private readonly runner: SessionReader,
    private readonly sessions: ActiveSessionLookup,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async verify(authorization: unknown): Promise<PlayerSessionResult> {
    const token = bearerToken(authorization);
    if (token === null) return reject('MISSING_CREDENTIALS');
    const now = this.clock();
    const claims = verifyPlayerAccessToken(token, this.key, now);
    if (!claims.ok) return reject(claims.reason);
    const session = await this.runner.read((tx) =>
      this.sessions.findActive(
        tx,
        claims.accountId,
        claims.sessionId,
        'JUGADOR',
        now,
      ),
    );
    if (
      !session ||
      session.rol !== 'JUGADOR' ||
      session.id.toLowerCase() !== claims.sessionId ||
      session.cuentaId.toLowerCase() !== claims.accountId
    )
      return reject('SESSION_INACTIVE');
    return {
      ok: true,
      player: {
        accountId: claims.accountId,
        sessionId: claims.sessionId,
        actor: { tipo: 'JUGADOR', actorId: claims.accountId },
        identityConfirmedAt: session.identidadConfirmadaEn,
      },
    };
  }
}
