import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { LoginAccount } from '../accounts/repositories/login-account.repository.js';
import type { AdminIdentity } from '../accounts/repositories/admin-identity.repository.js';
import type { IssuedAdminSession } from '../security/admin-sessions.service.js';
import { parsePlayerLoginInput } from './player-login.js';
import type { SecurityMailPayload } from '../../infrastructure/registration/security-mail-protection.js';

export const ADMIN_CODE_LIFETIME_MS = 10 * 60 * 1000;
export const ADMIN_CODE_RESEND_INTERVAL_MS = 60 * 1000;
export const ADMIN_CODE_MAX_ATTEMPTS = 5;

/** Contract AuthCredentials, same closed shape as the player login. */
export const parseAdminCredentials = parsePlayerLoginInput;

/** Contract CodeInput. */
export function parseAdminCodeInput(
  body: unknown,
): { ok: true; code: string } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'codigo'
  )
    return { ok: false };
  const code = (body as Record<string, unknown>).codigo;
  return typeof code === 'string' && /^[0-9]{6}$/.test(code)
    ? { ok: true, code }
    : { ok: false };
}

export interface AdminChallengeView {
  id: string;
  expiraEn: string;
  reenvioDisponibleEn: string;
  vigenciaSegundos: number;
  maximoIntentos: number;
}

function challengeView(id: string, at: Date): AdminChallengeView {
  return {
    id,
    expiraEn: new Date(at.getTime() + ADMIN_CODE_LIFETIME_MS).toISOString(),
    reenvioDisponibleEn: new Date(
      at.getTime() + ADMIN_CODE_RESEND_INTERVAL_MS,
    ).toISOString(),
    vigenciaSegundos: ADMIN_CODE_LIFETIME_MS / 1000,
    maximoIntentos: ADMIN_CODE_MAX_ATTEMPTS,
  };
}

/** Credentials already checked with Argon2id outside any transaction. */
export interface VerifiedAdminCredentials {
  accountId: string;
  passwordHash: string;
  email: string;
}

export interface AdminLoginDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  accounts: {
    findByNormalizedEmail(
      tx: PoolClient,
      email: string,
      role: 'ADMINISTRADOR',
    ): Promise<LoginAccount | null>;
  };
  identities: {
    findEnabled(
      tx: PoolClient,
      accountId: string,
    ): Promise<AdminIdentity | null>;
  };
  challenges: {
    create(
      tx: PoolClient,
      accountId: string,
      observedPasswordHash: string,
      id: string,
      value: { verifier: Uint8Array; encryptedMail: Uint8Array },
      clock: () => Date,
    ): Promise<boolean>;
    findDestination(tx: PoolClient, id: string): Promise<string | null>;
    resend(
      tx: PoolClient,
      id: string,
      value: { verifier: Uint8Array; encryptedMail: Uint8Array },
      clock: () => Date,
    ): Promise<boolean>;
    consume(
      tx: PoolClient,
      id: string,
      verifier: Uint8Array,
      clock: () => Date,
    ): Promise<{ kind: 'verified'; accountId: string } | { kind: 'invalid' }>;
  };
  passwords: {
    verify(password: string, encoded: string): Promise<boolean>;
    hash(password: string): Promise<string>;
  };
  protection: {
    generateAdminCode(): string;
    adminCodeVerifier(challengeId: string, code: string): Buffer;
    protectMail(payload: SecurityMailPayload): Uint8Array;
  };
  sessions: {
    issueForAdmin(
      tx: PoolClient,
      accountId: string,
      at: Date,
    ): Promise<IssuedAdminSession>;
  };
}

export type AdminChallengeResult =
  | { kind: 'success'; value: AdminChallengeView }
  | {
      kind: 'rejected';
      code: 'INVALID_CREDENTIALS' | 'RESOURCE_NOT_FOUND' | 'STATE_CONFLICT';
    };

export type AdminVerifyResult =
  | {
      kind: 'success';
      accountId: string;
      sessionId: string;
      /** Contains the refresh secret: the HTTP layer moves it to the cookie. */
      value: {
        accessToken: string;
        tokenType: 'Bearer';
        accessExpiresIn: number;
        sessionExpiresAt: string;
        sessionId: string;
        administrador: { id: string; nombre: string; rol: 'ADMINISTRADOR' };
        refreshToken: string;
      };
    }
  | { kind: 'rejected'; code: 'CODE_INVALID' };

/**
 * Administrator access in two steps: password (this service) and the code sent
 * by email. The password is verified before the transaction; the repository
 * compares the verified hash again under the account lock. Unknown accounts,
 * wrong passwords, unconfirmed or disabled accounts are one rejection and spend
 * one password verification.
 */
export class AdminLoginService {
  private decoy: Promise<string> | undefined;
  constructor(private readonly deps: AdminLoginDependencies) {}

  private decoyHash(): Promise<string> {
    this.decoy ??= this.deps.passwords.hash('señuelo-' + 'x'.repeat(24));
    return this.decoy;
  }

  async verifyCredentials(
    email: string,
    password: string,
  ): Promise<VerifiedAdminCredentials | null> {
    const account = await this.deps.runner.read((tx) =>
      this.deps.accounts.findByNormalizedEmail(tx, email, 'ADMINISTRADOR'),
    );
    const ok = await this.deps.passwords.verify(
      password,
      account ? account.contrasenaHash : await this.decoyHash(),
    );
    if (
      !account ||
      !ok ||
      account.correoConfirmadoEn === null ||
      account.situacionOperativa !== 'HABILITADA'
    )
      return null;
    return {
      accountId: account.id,
      passwordHash: account.contrasenaHash,
      email: account.correo,
    };
  }

  async createChallenge(
    tx: PoolClient,
    credentials: VerifiedAdminCredentials,
    at: Date,
  ): Promise<AdminChallengeResult> {
    const id = randomUUID();
    const code = this.deps.protection.generateAdminCode();
    const created = await this.deps.challenges.create(
      tx,
      credentials.accountId,
      credentials.passwordHash,
      id,
      {
        verifier: this.deps.protection.adminCodeVerifier(id, code),
        encryptedMail: this.deps.protection.protectMail({
          kind: 'ADMIN_CODE',
          challengeId: id,
          destinationEmail: credentials.email,
          code,
          expiresAt: new Date(at.getTime() + ADMIN_CODE_LIFETIME_MS),
        }),
      },
      () => at,
    );
    return created
      ? { kind: 'success', value: challengeView(id, at) }
      : { kind: 'rejected', code: 'INVALID_CREDENTIALS' };
  }

  async resend(
    tx: PoolClient,
    id: string,
    at: Date,
  ): Promise<AdminChallengeResult> {
    const destination = await this.deps.challenges.findDestination(tx, id);
    if (destination === null)
      return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    const code = this.deps.protection.generateAdminCode();
    const done = await this.deps.challenges.resend(
      tx,
      id,
      {
        verifier: this.deps.protection.adminCodeVerifier(id, code),
        encryptedMail: this.deps.protection.protectMail({
          kind: 'ADMIN_CODE',
          challengeId: id,
          destinationEmail: destination,
          code,
          expiresAt: new Date(at.getTime() + ADMIN_CODE_LIFETIME_MS),
        }),
      },
      () => at,
    );
    return done
      ? { kind: 'success', value: challengeView(id, at) }
      : { kind: 'rejected', code: 'STATE_CONFLICT' };
  }

  async verify(
    tx: PoolClient,
    id: string,
    code: string,
    at: Date,
  ): Promise<AdminVerifyResult> {
    const outcome = await this.deps.challenges.consume(
      tx,
      id,
      this.deps.protection.adminCodeVerifier(id, code),
      () => at,
    );
    if (outcome.kind !== 'verified')
      return { kind: 'rejected', code: 'CODE_INVALID' };
    const identity = await this.deps.identities.findEnabled(
      tx,
      outcome.accountId,
    );
    if (!identity) return { kind: 'rejected', code: 'CODE_INVALID' };
    const session = await this.deps.sessions.issueForAdmin(
      tx,
      outcome.accountId,
      at,
    );
    return {
      kind: 'success',
      accountId: outcome.accountId,
      sessionId: session.sessionId,
      value: {
        accessToken: session.accessToken,
        tokenType: session.tokenType,
        accessExpiresIn: session.accessExpiresIn,
        sessionExpiresAt: session.sessionExpiresAt.toISOString(),
        sessionId: session.sessionId,
        administrador: {
          id: identity.id,
          nombre: identity.nombre,
          rol: 'ADMINISTRADOR',
        },
        refreshToken: session.refreshToken,
      },
    };
  }
}
