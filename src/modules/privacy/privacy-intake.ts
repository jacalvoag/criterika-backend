import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import {
  recoverUnitOfWork,
  reject,
  type IdempotencyIntention,
  type IdempotentUnitOfWork,
  type OperationResponse,
} from '../auth/idempotent-auth-response.js';
import { parsePasswordRecoveryRequest } from '../auth/password-recovery.js';
import {
  parseRegistrationCodeInput,
  parseRegistrationIdempotencyKey,
  parseRegistrationId,
} from '../auth/registration-request.js';
import { bearerToken } from '../security/player-session-verifier.js';
import {
  INTAKE_TOKEN_TTL_MS,
  type IssueResult,
  type PostgresPrivacyIntakeRepository,
} from './repositories/privacy-intake.repository.js';

export const INTAKE_CHALLENGES_ROUTE = '/api/v1/privacy/intake-challenges';

/** The verified address behind a PrivacyIntakeBearer token; never a player session. */
export interface VerifiedIntake {
  credentialId: string;
  email: string;
}
export type IntakeResult = OperationResponse & { replayed: boolean };

export interface PrivacyIntakeDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  unitOfWork: IdempotentUnitOfWork;
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  protection: {
    generateRecoveryCode(): string;
    privacyIntakeCodeVerifier(id: string, email: string, code: string): Buffer;
    privacyIntakeToken(credentialId: string): string;
    privacyIntakeTokenVerifier(credentialId: string): Buffer;
    readPrivacyIntakeToken(token: unknown): string | null;
    protectMail(payload: {
      kind: 'PRIVACY_INTAKE_CODE';
      challengeId: string;
      destinationEmail: string;
      code: string;
      expiresAt: Date;
    }): Uint8Array;
  };
  intake: Pick<
    PostgresPrivacyIntakeRepository,
    'addressOf' | 'issueCode' | 'verifyCode' | 'activeCredential'
  >;
  clock?: () => Date;
}

const failure = (code: Parameters<typeof reject>[0]): IntakeResult => ({
  ...reject(code),
  replayed: false,
});

/**
 * POST /privacy/intake-challenges, .../resend and .../verify. Public routes:
 * the answer never depends on whether an account uses the address, the code
 * goes out sealed through the security mail worker after commit, and a
 * verified code yields a 30-minute credential limited to the privacy routes
 * of that address. It is not a player session and proves no identity.
 */
export class PrivacyIntakeService {
  constructor(private readonly d: PrivacyIntakeDependencies) {}

  private get clock() {
    return this.d.clock ?? (() => new Date());
  }

  private issue(
    tx: PoolClient,
    email: string,
    clock: () => Date,
    replacing?: string,
  ): Promise<IssueResult> {
    const challengeId = randomUUID();
    const code = this.d.protection.generateRecoveryCode();
    return this.d.intake.issueCode(
      tx,
      {
        challengeId,
        email,
        verifier: this.d.protection.privacyIntakeCodeVerifier(
          challengeId,
          email,
          code,
        ),
        seal: (expiresAt) =>
          this.d.protection.protectMail({
            kind: 'PRIVACY_INTAKE_CODE',
            challengeId,
            destinationEmail: email,
            code,
            expiresAt,
          }),
        replacing,
      },
      clock,
    );
  }

  private static issued(result: IssueResult): OperationResponse {
    if (result.ok)
      return { status: 202, body: result.challenge as unknown as JsonValue };
    if (result.reason === 'NOT_FOUND') return reject('RESOURCE_NOT_FOUND');
    return {
      status: 429,
      body: { code: 'RATE_LIMITED', retryAfterSeconds: result.retryAfterSeconds },
    };
  }

  async start(
    body: unknown,
    key: unknown,
    requestId: string,
  ): Promise<IntakeResult> {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return failure(parsedKey.reason);
    const parsed = parsePasswordRecoveryRequest(body);
    if (!parsed.ok) return failure('VALIDATION_FAILED');
    const intention = { key: parsedKey.value, route: INTAKE_CHALLENGES_ROUTE };
    return recoverUnitOfWork(
      await this.d.unitOfWork.execute(
        intention,
        this.d.idempotency.fingerprint(intention, { correo: parsed.email }),
        async (tx, clock) =>
          PrivacyIntakeService.issued(await this.issue(tx, parsed.email, clock)),
        this.clock,
        requestId,
      ),
    );
  }

  async resend(
    challengeId: unknown,
    key: unknown,
    requestId: string,
  ): Promise<IntakeResult> {
    const id = parseRegistrationId(challengeId);
    if (!id.ok) return failure('INVALID_REQUEST');
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return failure(parsedKey.reason);
    const intention = {
      key: parsedKey.value,
      route: `${INTAKE_CHALLENGES_ROUTE}/${id.value}/resend`,
    };
    return recoverUnitOfWork(
      await this.d.unitOfWork.execute(
        intention,
        this.d.idempotency.fingerprint(intention, {}),
        async (tx, clock) => {
          const email = await this.d.intake.addressOf(tx, id.value);
          if (!email) return reject('RESOURCE_NOT_FOUND');
          return PrivacyIntakeService.issued(
            await this.issue(tx, email, clock, id.value),
          );
        },
        this.clock,
        requestId,
      ),
    );
  }

  async verify(
    challengeId: unknown,
    body: unknown,
    key: unknown,
    requestId: string,
  ): Promise<IntakeResult> {
    const id = parseRegistrationId(challengeId);
    if (!id.ok) return failure('INVALID_REQUEST');
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return failure(parsedKey.reason);
    const code = parseRegistrationCodeInput(body);
    if (!code.ok) return failure('VALIDATION_FAILED');
    const intention = {
      key: parsedKey.value,
      route: `${INTAKE_CHALLENGES_ROUTE}/${id.value}/verify`,
    };
    const result = recoverUnitOfWork(
      await this.d.unitOfWork.execute(
        intention,
        // Bound to the code without storing it.
        this.d.idempotency.fingerprint(intention, { codigo: code.value }),
        async (tx, clock) => {
          const email = await this.d.intake.addressOf(tx, id.value);
          if (!email) return reject('CODE_INVALID');
          const credentialId = randomUUID();
          const verified = await this.d.intake.verifyCode(
            tx,
            {
              challengeId: id.value,
              email,
              expected: this.d.protection.privacyIntakeCodeVerifier(
                id.value,
                email,
                code.value,
              ),
              credentialId,
              credentialVerifier:
                this.d.protection.privacyIntakeTokenVerifier(credentialId),
            },
            clock,
          );
          if (verified.kind === 'INVALID') return reject('CODE_INVALID');
          if (verified.kind === 'EXPIRED') return reject('CODE_EXPIRED');
          // Only the credential ID is stored with the idempotent answer; the
          // token is derived again from it on every (re)play.
          return {
            status: 200,
            body: { credentialId, expiresIn: INTAKE_TOKEN_TTL_MS / 1000 },
          };
        },
        this.clock,
        requestId,
      ),
    );
    if (result.status !== 200) return result;
    const stored = result.body as { credentialId: string; expiresIn: number };
    return {
      ...result,
      body: {
        intakeToken: this.d.protection.privacyIntakeToken(stored.credentialId),
        expiresIn: stored.expiresIn,
      },
    };
  }

  /** Verifies a PrivacyIntakeBearer header; null for anything else, including player tokens. */
  async authenticate(header: unknown): Promise<VerifiedIntake | null> {
    const credentialId = this.d.protection.readPrivacyIntakeToken(
      bearerToken(header),
    );
    if (!credentialId) return null;
    const email = await this.d.runner.read((tx) =>
      this.stillActive(tx, credentialId),
    );
    return email ? { credentialId, email } : null;
  }

  /** Re-checks the credential inside a transaction with an instant read there. */
  async stillActive(tx: PoolClient, credentialId: string) {
    return this.d.intake.activeCredential(
      tx,
      credentialId,
      this.d.protection.privacyIntakeTokenVerifier(credentialId),
      this.clock(),
    );
  }
}
