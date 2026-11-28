import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PlayerSessionRepository } from './registration-player-sessions.service.js';

export const ADMIN_ACCESS_TTL_SECONDS = 900;
/** Absolute administrator session: eight hours, never extended by refresh. */
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export interface AdminAccessSigner {
  signAdminAccess(input: {
    accountId: string;
    sessionId: string;
    issuedAt: Date;
    expiresInSeconds: number;
  }): string;
}

export interface IssuedAdminSession {
  readonly sessionId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly tokenType: 'Bearer';
  readonly accessExpiresIn: number;
  readonly sessionExpiresAt: Date;
}

/** Sessions of the predefined administrators; the refresh secret is hashed and only travels in a cookie. */
export class AdminSessionsService {
  constructor(
    private readonly repository: PlayerSessionRepository,
    private readonly signer: AdminAccessSigner,
  ) {}

  /** The access never outlives the session: min(15 minutes, remaining time). */
  issueAccess(
    accountId: string,
    sessionId: string,
    at: Date,
    sessionExpiresAt: Date,
  ) {
    const remaining = Math.floor(
      (sessionExpiresAt.getTime() - at.getTime()) / 1000,
    );
    if (!Number.isFinite(remaining) || remaining < 1)
      throw new RangeError('La sesión ya no admite un acceso nuevo.');
    const accessExpiresIn = Math.min(ADMIN_ACCESS_TTL_SECONDS, remaining);
    const accessToken = this.signer.signAdminAccess({
      accountId,
      sessionId,
      issuedAt: at,
      expiresInSeconds: accessExpiresIn,
    });
    if (accessToken.length < 32 || accessToken.length > 4096)
      throw new RangeError('Credencial de acceso inválida.');
    return { accessToken, accessExpiresIn } as const;
  }

  async issueForAdmin(
    tx: PoolClient,
    accountId: string,
    at: Date,
  ): Promise<IssuedAdminSession> {
    const expiresAt = new Date(at.getTime() + ADMIN_SESSION_TTL_MS);
    const sessionId = randomUUID();
    const refreshToken = randomBytes(32).toString('base64url');
    const access = this.issueAccess(accountId, sessionId, at, expiresAt);
    await this.repository.create(tx, {
      sessionId,
      accountId,
      refreshHash: createHash('sha256').update(refreshToken, 'ascii').digest(),
      createdAt: at,
      expiresAt,
    });
    return {
      sessionId,
      accessToken: access.accessToken,
      refreshToken,
      tokenType: 'Bearer',
      accessExpiresIn: access.accessExpiresIn,
      sessionExpiresAt: expiresAt,
    };
  }
}
