import type { JsonValue } from '../../database/persistence-values.js';
import type {
  IdempotencyIntention,
  IdempotentUnitOfWork,
} from '../auth/idempotent-auth-response.js';
import { parseRegistrationIdempotencyKey } from '../auth/registration-request.js';
import {
  ChannelRejection,
  problemResult,
  type ChannelResult,
} from './external-privacy.js';
import type { PostgresEmailConfirmationRepository } from './repositories/email-confirmation.repository.js';

export const EMAIL_CONFIRMATIONS_ROUTE = '/api/v1/privacy/email-confirmations';

export interface EmailConfirmationDependencies {
  unitOfWork: IdempotentUnitOfWork;
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  protection: {
    readEmailConfirmationToken(
      token: unknown,
    ): { challengeId: string; secret: string } | null;
    emailConfirmationVerifier(challengeId: string, secret: string): Buffer;
  };
  confirmations: Pick<PostgresEmailConfirmationRepository, 'confirm'>;
  clock?: () => Date;
}

/** Contract body: closed object with a 32–4096 character token. */
function parseToken(body: unknown): string | null {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'token'
  )
    return null;
  const { token } = body as { token: unknown };
  return typeof token === 'string' && token.length >= 32 && token.length <= 4096
    ? token
    : null;
}

/**
 * POST /privacy/email-confirmations: the token (not a six-digit code) that the
 * security mail worker sent to the approved new address. Success is 204;
 * an unknown, forged or used token is CODE_INVALID, an expired one
 * CODE_EXPIRED (both 401), an address taken meanwhile 409. Every rejection
 * rolls back, so nothing changes and the key stays free.
 */
export class EmailConfirmationService {
  constructor(private readonly d: EmailConfirmationDependencies) {}

  async confirm(
    body: unknown,
    key: unknown,
    requestId: string,
  ): Promise<ChannelResult> {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return problemResult(parsedKey.reason);
    const token = parseToken(body);
    if (!token) return problemResult('VALIDATION_FAILED');
    const intention = { key: parsedKey.value, route: EMAIL_CONFIRMATIONS_ROUTE };
    try {
      const result = await this.d.unitOfWork.execute(
        intention,
        // Keyed fingerprint: binds the token without storing it.
        this.d.idempotency.fingerprint(intention, { token }),
        async (tx, clock) => {
          const parsed = this.d.protection.readEmailConfirmationToken(token);
          if (!parsed) throw new ChannelRejection('CODE_INVALID');
          const done = await this.d.confirmations.confirm(
            tx,
            {
              challengeId: parsed.challengeId,
              expected: this.d.protection.emailConfirmationVerifier(
                parsed.challengeId,
                parsed.secret,
              ),
            },
            clock,
          );
          if (done.kind === 'INVALID') throw new ChannelRejection('CODE_INVALID');
          if (done.kind === 'EXPIRED') throw new ChannelRejection('CODE_EXPIRED');
          if (done.kind === 'EMAIL_TAKEN')
            throw new ChannelRejection('STATE_CONFLICT');
          return { status: 204, body: null };
        },
        this.d.clock,
        requestId,
      );
      if (result.kind === 'EXECUTED' || result.kind === 'REPLAY')
        return {
          status: result.status,
          body: result.body as JsonValue,
          replayed: result.kind === 'REPLAY',
        };
      return problemResult(
        result.kind === 'MISMATCH'
          ? 'IDEMPOTENCY_KEY_REUSED'
          : result.kind === 'IN_PROGRESS'
            ? 'REQUEST_IN_PROGRESS'
            : 'STATE_CONFLICT',
      );
    } catch (error) {
      if (error instanceof ChannelRejection)
        return problemResult(error.code, error.extra);
      throw error;
    }
  }
}
