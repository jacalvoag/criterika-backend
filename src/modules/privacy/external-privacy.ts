import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import type {
  IdempotencyIntention,
  IdempotentUnitOfWork,
} from '../auth/idempotent-auth-response.js';
import {
  parseRegistrationId,
  parseRegistrationIdempotencyKey,
} from '../auth/registration-request.js';
import { parseSessionLimit } from '../auth/player-session-management.js';
import {
  PROBLEMS,
  type ProblemCode,
} from '../economy/player-economy-problem.js';
import {
  parsePrivacyRequestInput,
  type FieldError,
  type ParseResult,
  type PrivacyRequestInput,
} from './player-privacy-input.js';
import {
  decodePrivacyCursor,
  encodePrivacyCursor,
} from './player-privacy.service.js';
import type { VerifiedIntake } from './privacy-intake.js';
import type { PostgresExternalPrivacyRepository } from './repositories/external-privacy.repository.js';

export const EXTERNAL_REQUESTS_ROUTE = '/api/v1/privacy/requests';

export interface ExternalPrivacyRequest {
  name: string;
  request: PrivacyRequestInput;
}
/** Status and body of an answer; problems carry only their code (and field errors). */
export interface ChannelResult {
  status: number;
  body: JsonValue;
  replayed?: boolean;
}

export const problemResult = (
  code: ProblemCode,
  extra: Record<string, JsonValue> = {},
): ChannelResult => ({
  status: PROBLEMS[code].status,
  body: { code, ...extra },
});

/** Thrown inside a unit of work so the case, the key and the audit roll back. */
export class ChannelRejection extends Error {
  constructor(
    readonly code: ProblemCode,
    readonly extra: Record<string, JsonValue> = {},
  ) {
    super(code);
  }
}

/** ExternalPrivacyRequestInput: the own request rules plus the declared requester name. */
export function parseExternalPrivacyRequestInput(
  body: unknown,
): ParseResult<ExternalPrivacyRequest> {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return { ok: false, code: 'INVALID_REQUEST' };
  const { nombreSolicitante, ...rest } = body as Record<string, unknown>;
  const parsed = parsePrivacyRequestInput(rest);
  if (!parsed.ok && parsed.code === 'INVALID_REQUEST') return parsed;
  const errors: FieldError[] = parsed.ok ? [] : [...parsed.errors];
  const name =
    typeof nombreSolicitante === 'string' ? nombreSolicitante.trim() : '';
  if (nombreSolicitante === undefined)
    errors.unshift({
      path: 'nombreSolicitante',
      code: 'REQUIRED',
      message: 'Campo obligatorio.',
    });
  else if (
    typeof nombreSolicitante !== 'string' ||
    name.length < 1 ||
    nombreSolicitante.length > 120
  )
    errors.unshift({
      path: 'nombreSolicitante',
      code: 'LENGTH',
      message: 'Longitud fuera de rango.',
    });
  if (errors.length || !parsed.ok)
    return { ok: false, code: 'VALIDATION_FAILED', errors };
  return { ok: true, value: { name, request: parsed.value } };
}

export interface ExternalPrivacyDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  unitOfWork: IdempotentUnitOfWork;
  idempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  intake: {
    stillActive(tx: PoolClient, credentialId: string): Promise<string | null>;
  };
  cases: Pick<
    PostgresExternalPrivacyRepository,
    'listByAddress' | 'findByAddress' | 'createExternal'
  >;
  clock?: () => Date;
}

/**
 * POST and GET /privacy/requests and GET /privacy/requests/{requestId} with a
 * PrivacyIntakeBearer credential. Everything is scoped by the verified
 * address, which is re-checked inside each snapshot or transaction. The
 * answers carry the minimal external state only: no profile or case details.
 */
export class ExternalPrivacyService {
  constructor(private readonly d: ExternalPrivacyDependencies) {}

  private get clock() {
    return this.d.clock ?? (() => new Date());
  }

  private async active(tx: PoolClient, who: VerifiedIntake) {
    return (
      (await this.d.intake.stillActive(tx, who.credentialId)) === who.email
    );
  }

  async create(
    who: VerifiedIntake,
    body: unknown,
    key: unknown,
    requestId: string,
  ): Promise<ChannelResult> {
    const parsedKey = parseRegistrationIdempotencyKey(key);
    if (!parsedKey.ok) return problemResult(parsedKey.reason);
    const parsed = parseExternalPrivacyRequestInput(body);
    if (!parsed.ok)
      return parsed.code === 'VALIDATION_FAILED'
        ? problemResult('VALIDATION_FAILED', {
            errors: parsed.errors as unknown as JsonValue,
          })
        : problemResult(parsed.code);
    const intention = { key: parsedKey.value, route: EXTERNAL_REQUESTS_ROUTE };
    try {
      const result = await this.d.unitOfWork.execute(
        intention,
        // The address is part of the intention: another address with the
        // same key is a different request, never a replay.
        this.d.idempotency.fingerprint(intention, {
          correo: who.email,
          solicitud: parsed.value as unknown as JsonValue,
        }),
        async (tx, clock) => {
          if (!(await this.active(tx, who)))
            throw new ChannelRejection('AUTHENTICATION_REQUIRED');
          const created = await this.d.cases.createExternal(
            tx,
            { name: parsed.value.name, email: who.email },
            parsed.value.request,
            clock(),
          );
          if (!created.ok)
            throw new ChannelRejection(
              created.reason === 'UNKNOWN_PURPOSE'
                ? 'VALIDATION_FAILED'
                : 'PRIVACY_REQUEST_PENDING',
            );
          // The effect may have waited for locks: authorize again.
          if (!(await this.active(tx, who)))
            throw new ChannelRejection('AUTHENTICATION_REQUIRED');
          return {
            status: 202,
            body: created.receipt as unknown as JsonValue,
          };
        },
        this.clock,
        requestId,
      );
      // A replay never reaches the effect, so the credential is checked here:
      // one that was revoked or replaced no longer reads its earlier answer.
      if (
        result.kind === 'REPLAY' &&
        !(await this.d.runner.read((tx) => this.active(tx, who)))
      )
        return problemResult('AUTHENTICATION_REQUIRED');
      if (result.kind === 'EXECUTED' || result.kind === 'REPLAY')
        return {
          status: result.status,
          body: result.body,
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

  async list(
    who: VerifiedIntake,
    input: { cursor: unknown; limit: unknown },
  ): Promise<ChannelResult> {
    const limit = parseSessionLimit(input.limit);
    if (!limit.ok) return problemResult('VALIDATION_FAILED');
    const cursor = decodePrivacyCursor(input.cursor);
    if (!cursor.ok) return problemResult('INVALID_CURSOR');
    return this.d.runner.read(async (tx) => {
      if (!(await this.active(tx, who)))
        return problemResult('AUTHENTICATION_REQUIRED');
      const page = await this.d.cases.listByAddress(
        tx,
        who.email,
        limit.value,
        cursor.afterId,
      );
      if (!page) return problemResult('INVALID_CURSOR');
      return {
        status: 200,
        body: {
          items: page.items as unknown as JsonValue,
          nextCursor: page.nextId ? encodePrivacyCursor(page.nextId) : null,
        },
      };
    });
  }

  async get(who: VerifiedIntake, requestId: unknown): Promise<ChannelResult> {
    const id = parseRegistrationId(requestId);
    if (!id.ok) return problemResult('INVALID_REQUEST');
    return this.d.runner.read(async (tx) => {
      if (!(await this.active(tx, who)))
        return problemResult('AUTHENTICATION_REQUIRED');
      const status = await this.d.cases.findByAddress(tx, who.email, id.value);
      return status
        ? { status: 200, body: status as unknown as JsonValue }
        : problemResult('RESOURCE_NOT_FOUND');
    });
  }
}
