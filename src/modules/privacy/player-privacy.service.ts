import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import { parseSessionLimit } from '../auth/player-session-management.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PrivacyRequestInput } from './player-privacy-input.js';
import type {
  PrivacyMessageView,
  PrivacyReceiptView,
  PrivacyRequestView,
} from './repositories/player-privacy.repository.js';

/** Route of the idempotency scope; the owner is always the verified account. */
export const PRIVACY_REQUESTS_ROUTE = '/api/v1/me/privacy/requests';
export const DELETION_REQUESTS_ROUTE = '/api/v1/me/deletion-requests';
const DELETION_DESCRIPTION =
  'Confirmación de cancelación total de la cuenta desde la aplicación.';
export const DELETION_RECEIPT_MESSAGE =
  'Tu cuenta quedó restringida y tus sesiones se cerraron. La eliminación no es inmediata: una persona revisará la solicitud y, si no hay una retención aplicable, la supresión se ejecutará después. El estado se consulta por el canal externo verificado.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_VERSION = 1;

export type PrivacyRejectionCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'RESOURCE_NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'INVALID_CURSOR'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'STATE_CONFLICT'
  | 'PRIVACY_REQUEST_PENDING'
  | 'REAUTHENTICATION_REQUIRED';
type Rejected = { kind: 'rejected'; code: PrivacyRejectionCode };

export interface PlayerPrivacyDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  management: {
    lockOwned(
      tx: PoolClient,
      accountId: string,
      sessionIds: string[],
    ): Promise<void>;
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
    hasRecentConfirmation(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  restrictForCancellation(
    tx: PoolClient,
    accountId: string,
    at: Date,
  ): Promise<void>;
  idempotency: {
    claim(
      client: PoolClient,
      identity: {
        cuentaId: string;
        sesionId: string;
        metodo: 'POST';
        ruta: string;
        clave: string;
      },
      body: unknown,
      now: Date,
      clock?: () => Date,
    ): Promise<IdempotencyClaim>;
    confirm(
      client: PoolClient,
      id: string,
      codigoHttp: number,
      respuesta: JsonValue,
    ): Promise<void>;
  };
  cases: {
    listOwned(
      tx: PoolClient,
      accountId: string,
      limit: number,
      afterId?: string,
    ): Promise<{ items: PrivacyRequestView[]; nextId: string | null } | null>;
    findOwned(
      tx: PoolClient,
      accountId: string,
      id: string,
    ): Promise<PrivacyRequestView | null>;
    createOwned(
      tx: PoolClient,
      accountId: string,
      input: PrivacyRequestInput,
      at: Date,
    ): Promise<
      | { ok: true; receipt: PrivacyReceiptView }
      | { ok: false; reason: 'UNKNOWN_PURPOSE' | 'EQUIVALENT_PENDING' }
    >;
    addMessage(
      tx: PoolClient,
      accountId: string,
      id: string,
      message: string,
      at: Date,
    ): Promise<
      | { ok: true; message: PrivacyMessageView }
      | { ok: false; reason: 'NOT_FOUND' | 'CASE_CLOSED' }
    >;
  };
  clock?: () => Date;
}

class Rejection extends Error {
  constructor(readonly code: PrivacyRejectionCode) {
    super(code);
  }
}

/** Opaque, versioned and unsigned: the anchor is always resolved inside the authenticated account. */
export function encodePrivacyCursor(id: string): string {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, s: id })).toString(
    'base64url',
  );
}

export function decodePrivacyCursor(
  cursor: unknown,
): { ok: true; afterId: string | undefined } | { ok: false } {
  if (cursor === undefined) return { ok: true, afterId: undefined };
  if (
    typeof cursor !== 'string' ||
    cursor.length === 0 ||
    cursor.length > 512 ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  )
    return { ok: false };
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join(',') === 's,v' &&
      (value as { v: unknown }).v === CURSOR_VERSION &&
      typeof (value as { s: unknown }).s === 'string' &&
      UUID.test((value as { s: string }).s)
    )
      return { ok: true, afterId: (value as { s: string }).s.toLowerCase() };
  } catch {
    // Falls through to the invalid cursor result.
  }
  return { ok: false };
}

/**
 * Own privacy requests (ARCO and revocation) of the authenticated player.
 * Ownership is decided in SQL by the verified account, never by the ID alone.
 * The session is checked again inside every snapshot or transaction, but
 * sanctions, processing restrictions or a pending acceptance do not matter:
 * the contract keeps this right for a restricted player. Rejections throw so
 * the case, its purposes, the message, the claim and the audit roll back.
 */
export class PlayerPrivacyService {
  constructor(private readonly d: PlayerPrivacyDependencies) {}

  private get clock() {
    return this.d.clock ?? (() => new Date());
  }

  private active(tx: PoolClient, player: VerifiedPlayer) {
    return this.d.management.isOwnedActive(
      tx,
      player.accountId,
      player.sessionId,
      this.clock(),
    );
  }

  async list(
    player: VerifiedPlayer,
    input: { cursor: unknown; limit: unknown },
  ): Promise<
    | {
        kind: 'page';
        page: { items: PrivacyRequestView[]; nextCursor: string | null };
      }
    | Rejected
  > {
    const limit = parseSessionLimit(input.limit);
    if (!limit.ok) return { kind: 'rejected', code: 'VALIDATION_FAILED' };
    const cursor = decodePrivacyCursor(input.cursor);
    if (!cursor.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
    return this.d.runner.read(async (tx) => {
      if (!(await this.active(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const page = await this.d.cases.listOwned(
        tx,
        player.accountId,
        limit.value,
        cursor.afterId,
      );
      if (!page) return { kind: 'rejected', code: 'INVALID_CURSOR' } as const;
      return {
        kind: 'page',
        page: {
          items: page.items,
          nextCursor: page.nextId ? encodePrivacyCursor(page.nextId) : null,
        },
      } as const;
    });
  }

  async get(
    player: VerifiedPlayer,
    id: string,
  ): Promise<{ kind: 'request'; request: PrivacyRequestView } | Rejected> {
    return this.d.runner.read(async (tx) => {
      if (!(await this.active(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const request = await this.d.cases.findOwned(tx, player.accountId, id);
      return request
        ? ({ kind: 'request', request } as const)
        : ({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' } as const);
    });
  }

  async create(
    player: VerifiedPlayer,
    input: { input: PrivacyRequestInput; key: string; requestId: string },
  ): Promise<
    | { kind: 'created'; receipt: PrivacyReceiptView; replayed: boolean }
    | Rejected
  > {
    return this.idempotent(
      player,
      PRIVACY_REQUESTS_ROUTE,
      input,
      input.input,
      async (tx) => {
        const created = await this.d.cases.createOwned(
          tx,
          player.accountId,
          input.input,
          this.clock(),
        );
        if (!created.ok)
          throw new Rejection(
            created.reason === 'UNKNOWN_PURPOSE'
              ? 'VALIDATION_FAILED'
              : 'PRIVACY_REQUEST_PENDING',
          );
        return { status: 202, body: created.receipt };
      },
    ).then((r) =>
      r.kind === 'done'
        ? {
            kind: 'created' as const,
            receipt: r.body as PrivacyReceiptView,
            replayed: r.replayed,
          }
        : r,
    );
  }

  /**
   * The owner's confirmed cancellation: one transaction opens the CANCELACION
   * case, restricts the account, revokes every session (the current one too)
   * and cancels the active attempt. Nothing is erased here: the case follows
   * the usual review, hold and erasure processes. The session that confirms
   * dies in the same transaction, so the stored answer is the only way to
   * replay it and the final session check is skipped.
   */
  async requestDeletion(
    player: VerifiedPlayer,
    input: { key: string; requestId: string },
  ): Promise<
    | {
        kind: 'created';
        receipt: {
          solicitud: PrivacyReceiptView;
          cuentaRestringida: true;
          sesionesRevocadas: true;
          mensaje: string;
        };
        replayed: boolean;
      }
    | Rejected
  > {
    return this.idempotent(
      player,
      DELETION_REQUESTS_ROUTE,
      input,
      { confirmarEliminacion: true },
      async (tx) => {
        const at = this.clock();
        const created = await this.d.cases.createOwned(
          tx,
          player.accountId,
          {
            type: 'CANCELACION',
            scope: 'TODOS_MIS_DATOS',
            description: DELETION_DESCRIPTION,
            rectifications: [],
            purposes: [],
          },
          at,
        );
        if (!created.ok) throw new Rejection('PRIVACY_REQUEST_PENDING');
        await this.d.restrictForCancellation(tx, player.accountId, at);
        return {
          status: 202,
          body: {
            solicitud: created.receipt,
            cuentaRestringida: true,
            sesionesRevocadas: true,
            mensaje: DELETION_RECEIPT_MESSAGE,
          },
        };
      },
      { recentIdentity: true, revokesSession: true },
    ).then((r) =>
      r.kind === 'done'
        ? {
            kind: 'created' as const,
            receipt: r.body as never,
            replayed: r.replayed,
          }
        : r,
    );
  }

  async addMessage(
    player: VerifiedPlayer,
    input: { caseId: string; message: string; key: string; requestId: string },
  ): Promise<
    | { kind: 'created'; message: PrivacyMessageView; replayed: boolean }
    | Rejected
  > {
    const caseId = input.caseId.toLowerCase();
    return this.idempotent(
      player,
      `${PRIVACY_REQUESTS_ROUTE}/${caseId}/messages`,
      input,
      { mensaje: input.message },
      async (tx) => {
        const added = await this.d.cases.addMessage(
          tx,
          player.accountId,
          caseId,
          input.message,
          this.clock(),
        );
        if (!added.ok)
          throw new Rejection(
            added.reason === 'NOT_FOUND'
              ? 'RESOURCE_NOT_FOUND'
              : 'STATE_CONFLICT',
          );
        return { status: 201, body: added.message };
      },
    ).then((r) =>
      r.kind === 'done'
        ? {
            kind: 'created' as const,
            message: r.body as PrivacyMessageView,
            replayed: r.replayed,
          }
        : r,
    );
  }

  /**
   * Same order as the other player writers: account and session locks, key
   * claim, session check, effect, session check again with a later instant
   * (the effect can wait for row locks), then the stored answer.
   */
  private async idempotent(
    player: VerifiedPlayer,
    route: string,
    input: { key: string; requestId: string },
    body: unknown,
    effect: (tx: PoolClient) => Promise<{ status: number; body: object }>,
    options: { recentIdentity?: boolean; revokesSession?: boolean } = {},
  ): Promise<{ kind: 'done'; body: unknown; replayed: boolean } | Rejected> {
    try {
      return await this.d.runner.run(
        {
          requestId: input.requestId,
          tipo: 'JUGADOR',
          actorId: player.accountId,
        },
        async (tx) => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: player.accountId,
              sesionId: player.sessionId,
              metodo: 'POST',
              ruta: route,
              clave: input.key,
            },
            body,
            this.clock(),
            this.clock,
          );
          if (!(await this.active(tx, player)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (claim.kind === 'REPLAY')
            return {
              kind: 'done',
              body: claim.respuesta,
              replayed: true,
            } as const;
          if (claim.kind === 'MISMATCH')
            throw new Rejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new Rejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED') throw new Rejection('STATE_CONFLICT');
          if (
            options.recentIdentity &&
            !(await this.d.management.hasRecentConfirmation(
              tx,
              player.accountId,
              player.sessionId,
              this.clock(),
            ))
          )
            throw new Rejection('REAUTHENTICATION_REQUIRED');
          const result = await effect(tx);
          if (!options.revokesSession && !(await this.active(tx, player)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          await this.d.idempotency.confirm(
            tx,
            claim.id,
            result.status,
            result.body as unknown as JsonValue,
          );
          return { kind: 'done', body: result.body, replayed: false } as const;
        },
      );
    } catch (error) {
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }
}
