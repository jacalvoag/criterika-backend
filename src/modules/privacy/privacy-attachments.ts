import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type {
  IdempotencyIntention,
  IdempotentUnitOfWork,
} from '../auth/idempotent-auth-response.js';
import type { MediaObjects } from '../media/media-objects.port.js';
import type { MediaInfoView } from '../media/repositories/player-media.repository.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  ChannelRejection,
  problemResult,
  type ChannelResult,
} from './external-privacy.js';
import { inspectEvidence } from './privacy-evidence.js';
import type { VerifiedIntake } from './privacy-intake.js';
import type {
  CaseOwner,
  PostgresPrivacyEvidenceRepository,
} from './repositories/privacy-evidence.repository.js';

/** A staged file not attached within this time is removed by the purge worker. */
const EVIDENCE_STAGING_MS = 15 * 60 * 1000;
const route = (caseId: string) =>
  `/api/v1/privacy/requests/${caseId}/attachments`;
const fileError = (code: string, message: string) => ({
  errors: [{ path: 'archivo', code, message }],
});
const INSPECTION_ERRORS = {
  INVALID_FILE: fileError(
    'INVALID_FILE',
    'El archivo está dañado o no es un PDF o imagen válidos.',
  ),
  ACTIVE_CONTENT: fileError(
    'ACTIVE_CONTENT',
    'El PDF contiene contenido activo, cifrado o incrustado; expórtalo de nuevo sin él.',
  ),
  DIMENSIONS_EXCEEDED: fileError(
    'DIMENSIONS_EXCEEDED',
    'La imagen supera 4096 px por lado.',
  ),
};

export type AttachmentActor =
  | { kind: 'player'; player: VerifiedPlayer }
  | { kind: 'intake'; intake: VerifiedIntake };

export interface PrivacyAttachmentDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  management: {
    lockOwned(tx: PoolClient, accountId: string, ids: string[]): Promise<void>;
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  /** Player writes: the authenticated idempotency store, bound to the session. */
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
      status: number,
      body: JsonValue,
    ): Promise<void>;
  };
  /** External writes: the public unit of work, bound to the verified address. */
  unitOfWork: IdempotentUnitOfWork;
  publicIdempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  intake: {
    stillActive(tx: PoolClient, credentialId: string): Promise<string | null>;
  };
  evidence: Pick<
    PostgresPrivacyEvidenceRepository,
    'reachable' | 'stage' | 'attach'
  >;
  objects: MediaObjects | null;
  clock?: () => Date;
  newObjectId?: () => string;
}

/**
 * POST /privacy/requests/{requestId}/attachments for the case holder (player
 * session) or the verified address (intake credential). The file is checked
 * by content, stored privately under the media prefix with a server key and
 * only ever served by GET /media/{id} under the evidence rule. The bytes are
 * never logged. Authorization is decided again inside the transaction that
 * attaches the file, after the case lock.
 */
export class PrivacyAttachmentService {
  constructor(private readonly d: PrivacyAttachmentDependencies) {}

  private get clock() {
    return this.d.clock ?? (() => new Date());
  }

  private owner(actor: AttachmentActor): CaseOwner {
    return actor.kind === 'player'
      ? { kind: 'account', accountId: actor.player.accountId }
      : { kind: 'address', email: actor.intake.email };
  }

  private async authorized(tx: PoolClient, actor: AttachmentActor) {
    return actor.kind === 'player'
      ? this.d.management.isOwnedActive(
          tx,
          actor.player.accountId,
          actor.player.sessionId,
          this.clock(),
        )
      : (await this.d.intake.stillActive(tx, actor.intake.credentialId)) ===
          actor.intake.email;
  }

  private context(actor: AttachmentActor, requestId: string): TransactionContext {
    return actor.kind === 'player'
      ? { requestId, tipo: 'JUGADOR', actorId: actor.player.accountId }
      : { requestId, tipo: 'SISTEMA' };
  }

  async attach(
    actor: AttachmentActor,
    input: { caseId: string; upload: Buffer; key: string; requestId: string },
  ): Promise<ChannelResult> {
    const caseId = input.caseId.toLowerCase();
    const inspected = await inspectEvidence(input.upload);
    if (!inspected.ok)
      return inspected.reason === 'UNSUPPORTED_TYPE'
        ? problemResult('UNSUPPORTED_MEDIA_TYPE')
        : problemResult(
            'VALIDATION_FAILED',
            INSPECTION_ERRORS[inspected.reason] as unknown as Record<
              string,
              JsonValue
            >,
          );
    const objects = this.d.objects;
    if (!objects) return problemResult('SERVICE_UNAVAILABLE');
    const owner = this.owner(actor);
    const file = {
      objectKey: `${objects.prefix}media/evidence/${(this.d.newObjectId ?? randomUUID)()}`,
      contentType: inspected.contentType,
      bytes: inspected.data.length,
      width: inspected.width,
      height: inspected.height,
      sha256: createHash('sha256').update(inspected.data).digest(),
    };
    const staged = await this.d.runner.run(
      this.context(actor, input.requestId),
      async (tx) => {
        if (!(await this.authorized(tx, actor)))
          return problemResult('AUTHENTICATION_REQUIRED');
        const reach = await this.d.evidence.reachable(tx, owner, caseId);
        if (reach === 'NOT_FOUND') return problemResult('RESOURCE_NOT_FOUND');
        if (reach === 'CLOSED') return problemResult('STATE_CONFLICT');
        return this.d.evidence.stage(
          tx,
          actor.kind === 'player' ? actor.player.accountId : null,
          file,
          new Date(this.clock().getTime() + EVIDENCE_STAGING_MS),
        );
      },
    );
    if ('status' in staged) return staged;
    try {
      await objects.put(file.objectKey, inspected.data, inspected.contentType);
    } catch {
      return problemResult('SERVICE_UNAVAILABLE');
    }
    const fingerprint = {
      solicitudId: caseId,
      archivoSha256: createHash('sha256').update(input.upload).digest('hex'),
    };
    const effect = async (tx: PoolClient): Promise<ChannelResult> => {
      const attached = await this.d.evidence.attach(
        tx,
        owner,
        caseId,
        staged.id,
        this.clock(),
      );
      if (attached === 'NOT_FOUND')
        throw new ChannelRejection('RESOURCE_NOT_FOUND');
      if (attached === 'CLOSED' || attached === 'GONE')
        throw new ChannelRejection('STATE_CONFLICT');
      if (attached === 'TOO_MANY')
        throw new ChannelRejection(
          'VALIDATION_FAILED',
          fileError('TOO_MANY', 'La solicitud ya tiene cinco documentos.'),
        );
      if (!(await this.authorized(tx, actor)))
        throw new ChannelRejection('AUTHENTICATION_REQUIRED');
      return { status: 201, body: staged as unknown as JsonValue };
    };
    try {
      return actor.kind === 'player'
        ? await this.asPlayer(actor.player, input, caseId, fingerprint, effect)
        : await this.asIntake(actor.intake, input, caseId, fingerprint, effect);
    } catch (error) {
      if (error instanceof ChannelRejection)
        return problemResult(error.code, error.extra);
      throw error;
    }
  }

  /** Same order as the other player writers: locks, claim, session, effect, session. */
  private asPlayer(
    player: VerifiedPlayer,
    input: { key: string; requestId: string },
    caseId: string,
    fingerprint: object,
    effect: (tx: PoolClient) => Promise<ChannelResult>,
  ): Promise<ChannelResult> {
    return this.d.runner.run(
      { requestId: input.requestId, tipo: 'JUGADOR', actorId: player.accountId },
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
            ruta: route(caseId),
            clave: input.key,
          },
          fingerprint,
          this.clock(),
          this.clock,
        );
        if (
          !(await this.d.management.isOwnedActive(
            tx,
            player.accountId,
            player.sessionId,
            this.clock(),
          ))
        )
          throw new ChannelRejection('AUTHENTICATION_REQUIRED');
        if (claim.kind === 'REPLAY')
          return { status: 201, body: claim.respuesta, replayed: true };
        if (claim.kind === 'MISMATCH')
          throw new ChannelRejection('IDEMPOTENCY_KEY_REUSED');
        if (claim.kind === 'IN_PROGRESS')
          throw new ChannelRejection('REQUEST_IN_PROGRESS');
        if (claim.kind === 'EXPIRED')
          throw new ChannelRejection('STATE_CONFLICT');
        const result = await effect(tx);
        await this.d.idempotency.confirm(tx, claim.id, 201, result.body);
        return { ...result, replayed: false };
      },
    );
  }

  private async asIntake(
    intake: VerifiedIntake,
    input: { key: string; requestId: string },
    caseId: string,
    fingerprint: object,
    effect: (tx: PoolClient) => Promise<ChannelResult>,
  ): Promise<ChannelResult> {
    const intention = { key: input.key, route: route(caseId) };
    const result = await this.d.unitOfWork.execute(
      intention,
      this.d.publicIdempotency.fingerprint(intention, {
        correo: intake.email,
        ...fingerprint,
      }),
      async (tx) => {
        if (!(await this.authorized(tx, { kind: 'intake', intake })))
          throw new ChannelRejection('AUTHENTICATION_REQUIRED');
        const done = await effect(tx);
        return { status: done.status, body: done.body };
      },
      this.clock,
      input.requestId,
    );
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
  }
}
