import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
} from './idempotent-auth-response.js';
import {
  parseAdminCodeInput,
  parseAdminCredentials,
  type AdminChallengeResult,
  type AdminVerifyResult,
  type VerifiedAdminCredentials,
} from './admin-login.js';
import {
  parseRegistrationId,
  parseRegistrationIdempotencyKey,
} from './registration-request.js';

export const ADMIN_CHALLENGE_ROUTE = '/api/v1/admin/auth/challenges';
const challengeRoute = (id: string, action: 'resend' | 'verify') =>
  `${ADMIN_CHALLENGE_ROUTE}/${id}/${action}`;

export interface AdminLoginApplicationDependencies {
  login: {
    verifyCredentials(
      email: string,
      password: string,
    ): Promise<VerifiedAdminCredentials | null>;
    createChallenge(
      tx: PoolClient,
      credentials: VerifiedAdminCredentials,
      at: Date,
    ): Promise<AdminChallengeResult>;
    resend(tx: PoolClient, id: string, at: Date): Promise<AdminChallengeResult>;
    verify(
      tx: PoolClient,
      id: string,
      code: string,
      at: Date,
    ): Promise<AdminVerifyResult>;
  };
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  unitOfWork: IdempotentUnitOfWork;
}

/** Public administrator access routes. The refresh secret rides in the stored body and is moved to the cookie by HTTP. */
export class AdminLoginApplication {
  constructor(private readonly deps: AdminLoginApplicationDependencies) {}

  async createChallenge(body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsed = parseAdminCredentials(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = { key: parsedKey.value, route: ADMIN_CHALLENGE_ROUTE };
    const fingerprint = this.deps.idempotency.fingerprint(intention, {
      correo: parsed.value.email,
      contrasena: parsed.value.password,
    });
    // Argon2id runs before the transaction; the repository re-checks the hash under lock.
    const credentials = await this.deps.login.verifyCredentials(
      parsed.value.email,
      parsed.value.password,
    );
    if (!credentials)
      return { ...reject('INVALID_CREDENTIALS'), replayed: false };
    const result = await this.deps.unitOfWork.execute(
      intention,
      fingerprint,
      async (tx, clock) => {
        const outcome = await this.deps.login.createChallenge(
          tx,
          credentials,
          clock(),
        );
        return outcome.kind === 'rejected'
          ? reject(outcome.code as 'INVALID_CREDENTIALS')
          : { status: 202, body: outcome.value as unknown as JsonValue };
      },
      undefined,
      requestId,
    );
    return recoverUnitOfWork(result);
  }

  async resend(id: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsedId = parseRegistrationId(id);
    if (!parsedId.ok) return { ...reject('INVALID_REQUEST'), replayed: false };
    const intention = {
      key: parsedKey.value,
      route: challengeRoute(parsedId.value, 'resend'),
    };
    const result = await this.deps.unitOfWork.execute(
      intention,
      this.deps.idempotency.fingerprint(intention, {}),
      async (tx, clock) => {
        const outcome = await this.deps.login.resend(
          tx,
          parsedId.value,
          clock(),
        );
        return outcome.kind === 'rejected'
          ? reject(outcome.code as 'STATE_CONFLICT')
          : { status: 202, body: outcome.value as unknown as JsonValue };
      },
      undefined,
      requestId,
    );
    return recoverUnitOfWork(result);
  }

  async verify(id: unknown, body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsedId = parseRegistrationId(id);
    if (!parsedId.ok) return { ...reject('INVALID_REQUEST'), replayed: false };
    const parsed = parseAdminCodeInput(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = {
      key: parsedKey.value,
      route: challengeRoute(parsedId.value, 'verify'),
    };
    const result = await this.deps.unitOfWork.execute(
      intention,
      this.deps.idempotency.fingerprint(intention, { codigo: parsed.code }),
      async (tx, clock) => {
        const outcome = await this.deps.login.verify(
          tx,
          parsedId.value,
          parsed.code,
          clock(),
        );
        if (outcome.kind === 'rejected') return reject(outcome.code);
        return {
          status: 200,
          body: outcome.value as unknown as JsonValue,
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
