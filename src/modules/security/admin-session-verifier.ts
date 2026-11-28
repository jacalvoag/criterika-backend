import type { PoolClient } from 'pg';
import {
  verifyAccessToken,
  type PlayerAccessTokenKey,
} from './player-access-token.js';
import {
  permissionsOfAdministrator,
  type AdminPermission,
} from './admin-permissions.js';
import {
  bearerToken,
  PLAYER_AUTHENTICATION_ERROR_CODE,
} from './player-session-verifier.js';
import type { SessionIdentity } from './repositories/session-access.repository.js';

export const ADMIN_ACCESS_TOKEN_KEY = Symbol('ADMIN_ACCESS_TOKEN_KEY');

/** Administrator identity verified by signature, admin audience, claims and an active session. */
export interface VerifiedAdmin {
  readonly accountId: string;
  readonly sessionId: string;
  readonly actor: { readonly tipo: 'ADMINISTRADOR'; readonly actorId: string };
  readonly identityConfirmedAt: Date | null;
  readonly permissions: readonly AdminPermission[];
}

export type AdminSessionResult =
  | { ok: true; admin: VerifiedAdmin }
  | { ok: false; code: typeof PLAYER_AUTHENTICATION_ERROR_CODE };

interface ActiveSessionLookup {
  findActive(
    tx: PoolClient,
    accountId: string,
    sessionId: string,
    role: SessionIdentity['rol'],
    at: Date,
  ): Promise<SessionIdentity | null>;
}

const REJECTED: AdminSessionResult = {
  ok: false,
  code: PLAYER_AUTHENTICATION_ERROR_CODE,
};

export class AdminSessionVerifier {
  constructor(
    private readonly key: PlayerAccessTokenKey,
    private readonly runner: {
      read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    },
    private readonly sessions: ActiveSessionLookup,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async verify(authorization: unknown): Promise<AdminSessionResult> {
    const token = bearerToken(authorization);
    if (token === null) return REJECTED;
    const now = this.clock();
    const claims = verifyAccessToken(token, this.key, now, 'ADMINISTRADOR');
    if (!claims.ok) return REJECTED;
    const session = await this.runner.read((tx) =>
      this.sessions.findActive(
        tx,
        claims.accountId,
        claims.sessionId,
        'ADMINISTRADOR',
        now,
      ),
    );
    if (
      !session ||
      session.rol !== 'ADMINISTRADOR' ||
      session.id.toLowerCase() !== claims.sessionId ||
      session.cuentaId.toLowerCase() !== claims.accountId
    )
      return REJECTED;
    return {
      ok: true,
      admin: {
        accountId: claims.accountId,
        sessionId: claims.sessionId,
        actor: { tipo: 'ADMINISTRADOR', actorId: claims.accountId },
        identityConfirmedAt: session.identidadConfirmadaEn,
        permissions: permissionsOfAdministrator(),
      },
    };
  }
}
