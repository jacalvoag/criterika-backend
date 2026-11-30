import type { PoolClient } from 'pg';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
} from '../auth/idempotent-auth-response.js';
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
import type { EmailConfirmation } from './email-rectification.js';

export const EMAIL_CONFIRMATION_ROUTE = '/api/v1/privacy/email-confirmations';

/** Contract closed object `{ token }`, 32 to 4096 characters. The token is never trimmed. */
export function parseEmailConfirmation(
  body: unknown,
): { ok: true; token: string } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'token'
  )
    return { ok: false };
  const { token } = body as Record<string, unknown>;
  return typeof token === 'string' && token.length >= 32 && token.length <= 4096
    ? { ok: true, token }
    : { ok: false };
}

export interface EmailConfirmationDependencies {
  emails: {
    confirm(
      tx: PoolClient,
      token: string,
      clock: () => Date,
    ): Promise<EmailConfirmation>;
  };
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  unitOfWork: IdempotentUnitOfWork;
}

/**
 * Public confirmation of the address of an approved rectification. A token
 * that is wrong, used, expired or of another case answers the same 401; an
 * address taken meanwhile answers 409 and changes nothing.
 */
export class EmailConfirmationApplication {
  constructor(private readonly deps: EmailConfirmationDependencies) {}

  async confirm(body: unknown, key: unknown, requestId?: string) {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return { ...reject(parsedKey.reason), replayed: false };
    const parsed = parseEmailConfirmation(body);
    if (!parsed.ok) return { ...reject('VALIDATION_FAILED'), replayed: false };
    const intention = { key: parsedKey.value, route: EMAIL_CONFIRMATION_ROUTE };
    const result = await this.deps.unitOfWork.execute(
      intention,
      this.deps.idempotency.fingerprint(intention, { token: parsed.token }),
      async (tx, clock) => {
        const done = await this.deps.emails.confirm(tx, parsed.token, clock);
        if (done === 'CONFIRMED') return { status: 204, body: null };
        return done === 'CONFLICT'
          ? reject('STATE_CONFLICT')
          : reject('CODE_INVALID');
      },
      undefined,
      requestId,
    );
    return recoverUnitOfWork(result);
  }
}
