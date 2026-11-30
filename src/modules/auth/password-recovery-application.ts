import type { PoolClient } from 'pg';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
} from './idempotent-auth-response.js';
import {
  parsePasswordRecoveryRequest,
  parsePasswordResetInput,
  RECOVERY_ACKNOWLEDGEMENT,
} from './password-recovery.js';
import { parseRegistrationIdempotencyKey } from './registration-request.js';

export const PASSWORD_RECOVERY_REQUEST_ROUTE =
  '/api/v1/auth/password-reset-requests';
export const PASSWORD_RESET_ROUTE = '/api/v1/auth/password-resets';

export interface PasswordRecoveryApplicationDependencies {
  recovery: {
    request(tx: PoolClient, email: string, clock: () => Date): Promise<void>;
    reset(
      tx: PoolClient,
      email: string,
      code: string,
      newPasswordHash: string,
      clock: () => Date,
    ): Promise<boolean>;
  };
  passwords: { hash(password: string): Promise<string> };
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  unitOfWork: IdempotentUnitOfWork;
}

/** Public routes: the response never depends on whether an account exists. */
export class PasswordRecoveryApplication {
  constructor(private readonly deps: PasswordRecoveryApplicationDependencies) {}

  async request(body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsed = parsePasswordRecoveryRequest(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = {
      key: parsedKey.value,
      route: PASSWORD_RECOVERY_REQUEST_ROUTE,
    };
    const result = await this.deps.unitOfWork.execute(
      intention,
      this.deps.idempotency.fingerprint(intention, { correo: parsed.email }),
      async (tx, clock) => {
        await this.deps.recovery.request(tx, parsed.email, clock);
        return { status: 202, body: { ...RECOVERY_ACKNOWLEDGEMENT } };
      },
      undefined,
      requestId,
    );
    return recoverUnitOfWork(result);
  }

  async reset(body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsed = parsePasswordResetInput(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = { key: parsedKey.value, route: PASSWORD_RESET_ROUTE };
    // The fingerprint binds email, code and password without storing them.
    const fingerprint = this.deps.idempotency.fingerprint(intention, {
      correo: parsed.value.email,
      codigo: parsed.value.code,
      nuevaContrasena: parsed.value.newPassword,
    });
    // Argon2id runs before any SQL lock.
    const newHash = await this.deps.passwords.hash(parsed.value.newPassword);
    const result = await this.deps.unitOfWork.execute(
      intention,
      fingerprint,
      async (tx, clock) => {
        const done = await this.deps.recovery.reset(
          tx,
          parsed.value.email,
          parsed.value.code,
          newHash,
          clock,
        );
        return done ? { status: 204, body: null } : reject('CODE_INVALID');
      },
      undefined,
      requestId,
    );
    return recoverUnitOfWork(result);
  }
}
