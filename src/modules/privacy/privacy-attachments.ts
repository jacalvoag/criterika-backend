import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type {
  IdempotencyIntention,
  ProbingUnitOfWork,
  UnitOfWorkResult,
} from '../auth/idempotent-auth-response.js';
import type { MediaObjects } from '../media/media-objects.port.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  ChannelRejection,
  problemResult,
  type ChannelResult,
} from './external-privacy.js';
import { inspectEvidence } from './privacy-evidence.js';
import type { VerifiedIntake } from './privacy-intake.js';
import type { MediaInfoView } from '../media/repositories/player-media.repository.js';
import type {
  CaseOwner,
  NewEvidenceFile,
  PostgresPrivacyEvidenceRepository,
} from './repositories/privacy-evidence.repository.js';

/** A staged file not attached within this time is removed by the purge worker. */
const EVIDENCE_STAGING_MS = 15 * 60 * 1000;
/** The write runs while the staged file is locked, so it must be bounded. */
export const EVIDENCE_PUT_TIMEOUT_MS = 20_000;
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
  unitOfWork: ProbingUnitOfWork;
  publicIdempotency: {
    fingerprint(intention: IdempotencyIntention, body: unknown): Buffer;
  };
  intake: {
    stillActive(tx: PoolClient, credentialId: string): Promise<string | null>;
  };
  evidence: Pick<
    PostgresPrivacyEvidenceRepository,
    'reachable' | 'stage' | 'lockStaged' | 'attach'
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
 *
 * Order: the idempotency key is looked up before anything is staged or
 * written, so a replay, a reuse with another file or a request in progress
 * answers without creating a file or touching storage. Only an unknown key
 * stages the file, committed first so the object stays locatable. The write
 * then runs under the claimed key with the staged file locked, which keeps the
 * purge worker from taking it, and is bounded by a timeout.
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

  private context(
    actor: AttachmentActor,
    requestId: string,
  ): TransactionContext {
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
    const fingerprint = {
      solicitudId: caseId,
      archivoSha256: createHash('sha256').update(input.upload).digest('hex'),
    };
    const effect = async (
      tx: PoolClient,
      staged: MediaInfoView,
    ): Promise<ChannelResult> => {
      if (
        !(await this.d.evidence.lockStaged(
          tx,
          staged.id,
          file.objectKey,
          this.clock(),
        ))
      )
        throw new ChannelRejection('STATE_CONFLICT');
      if (!(await this.authorized(tx, actor)))
        throw new ChannelRejection('AUTHENTICATION_REQUIRED');
      try {
        await objects.put(
          file.objectKey,
          inspected.data,
          inspected.contentType,
          AbortSignal.timeout(EVIDENCE_PUT_TIMEOUT_MS),
        );
      } catch {
        throw new ChannelRejection('SERVICE_UNAVAILABLE');
      }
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
        ? await this.asPlayer(
            actor.player,
            input,
            caseId,
            owner,
            file,
            fingerprint,
            effect,
          )
        : await this.asIntake(
            actor.intake,
            input,
            caseId,
            owner,
            file,
            fingerprint,
            effect,
          );
    } catch (error) {
      if (error instanceof ChannelRejection)
        return problemResult(error.code, error.extra);
      throw error;
    }
  }

  private stageFile(
    tx: PoolClient,
    actor: AttachmentActor,
    owner: CaseOwner,
    caseId: string,
    file: NewEvidenceFile,
  ): Promise<MediaInfoView> {
    return this.d.evidence.reachable(tx, owner, caseId).then((reach) => {
      if (reach === 'NOT_FOUND')
        throw new ChannelRejection('RESOURCE_NOT_FOUND');
      if (reach === 'CLOSED') throw new ChannelRejection('STATE_CONFLICT');
      return this.d.evidence.stage(
        tx,
        actor.kind === 'player' ? actor.player.accountId : null,
        file,
        new Date(this.clock().getTime() + EVIDENCE_STAGING_MS),
      );
    });
  }

  /**
   * Player writes: the key is looked up and, if unknown, the file staged in
   * one transaction under the session lock; then the key is claimed with the
   * same order as the other player writers: locks, claim, session, effect.
   */
  private async asPlayer(
    player: VerifiedPlayer,
    input: { key: string; requestId: string },
    caseId: string,
    owner: CaseOwner,
    file: NewEvidenceFile,
    fingerprint: object,
    effect: (tx: PoolClient, staged: MediaInfoView) => Promise<ChannelResult>,
  ): Promise<ChannelResult> {
    const identity = {
      cuentaId: player.accountId,
      sesionId: player.sessionId,
      metodo: 'POST' as const,
      ruta: route(caseId),
      clave: input.key,
    };
    const context = {
      requestId: input.requestId,
      tipo: 'JUGADOR' as const,
      actorId: player.accountId,
    };
    const intent = await this.d.runner.run(context, async (tx) => {
      await this.d.management.lockOwned(tx, player.accountId, [
        player.sessionId,
      ]);
      const known = await this.probeAuthenticated(tx, identity, fingerprint);
      if (!(await this.authorized(tx, { kind: 'player', player })))
        throw new ChannelRejection('AUTHENTICATION_REQUIRED');
      if (known) return { kind: 'known', result: known } as const;
      const staged = await this.stageFile(
        tx,
        { kind: 'player', player },
        owner,
        caseId,
        file,
      );
      return { kind: 'staged', staged } as const;
    });
    if (intent.kind === 'known') return intent.result;
    return this.d.runner.run(context, async (tx) => {
      await this.d.management.lockOwned(tx, player.accountId, [
        player.sessionId,
      ]);
      const claim = await this.d.idempotency.claim(
        tx,
        identity,
        fingerprint,
        this.clock(),
        this.clock,
      );
      if (!(await this.authorized(tx, { kind: 'player', player })))
        throw new ChannelRejection('AUTHENTICATION_REQUIRED');
      const answered = this.recognized(claim);
      if (answered) return answered;
      if (claim.kind !== 'NEW') throw new ChannelRejection('STATE_CONFLICT');
      const result = await effect(tx, intent.staged);
      await this.d.idempotency.confirm(tx, claim.id, 201, result.body);
      return { ...result, replayed: false };
    });
  }

  private async probeAuthenticated(
    tx: PoolClient,
    identity: Parameters<
      PrivacyAttachmentDependencies['idempotency']['claim']
    >[1],
    fingerprint: object,
  ): Promise<ChannelResult | null> {
    await tx.query('SAVEPOINT attachment_probe');
    const claim = await this.d.idempotency.claim(
      tx,
      identity,
      fingerprint,
      this.clock(),
      this.clock,
    );
    if (claim.kind === 'NEW') {
      await tx.query('ROLLBACK TO SAVEPOINT attachment_probe');
      await tx.query('RELEASE SAVEPOINT attachment_probe');
      return null;
    }
    await tx.query('RELEASE SAVEPOINT attachment_probe');
    return this.recognized(claim);
  }

  private recognized(claim: IdempotencyClaim): ChannelResult | null {
    switch (claim.kind) {
      case 'REPLAY':
        return { status: 201, body: claim.respuesta, replayed: true };
      case 'MISMATCH':
        throw new ChannelRejection('IDEMPOTENCY_KEY_REUSED');
      case 'IN_PROGRESS':
        throw new ChannelRejection('REQUEST_IN_PROGRESS');
      case 'EXPIRED':
        throw new ChannelRejection('STATE_CONFLICT');
      default:
        return null;
    }
  }

  /**
   * External writes. The key is looked up before staging; a replay is only
   * answered while the credential that made the request is still active.
   */
  private async asIntake(
    intake: VerifiedIntake,
    input: { key: string; requestId: string },
    caseId: string,
    owner: CaseOwner,
    file: NewEvidenceFile,
    fingerprint: object,
    effect: (tx: PoolClient, staged: MediaInfoView) => Promise<ChannelResult>,
  ): Promise<ChannelResult> {
    const actor: AttachmentActor = { kind: 'intake', intake };
    const intention = { key: input.key, route: route(caseId) };
    const print = this.d.publicIdempotency.fingerprint(intention, {
      correo: intake.email,
      ...fingerprint,
    });
    const known = await this.d.unitOfWork.probe(
      intention,
      print,
      this.clock,
      input.requestId,
    );
    if (known.kind !== 'UNKNOWN') return this.intakeResult(known, actor);
    const staged = await this.d.runner.run(
      this.context(actor, input.requestId),
      async (tx) => {
        if (!(await this.authorized(tx, actor)))
          throw new ChannelRejection('AUTHENTICATION_REQUIRED');
        return this.stageFile(tx, actor, owner, caseId, file);
      },
    );
    const result = await this.d.unitOfWork.execute(
      intention,
      print,
      async (tx) => {
        if (!(await this.authorized(tx, actor)))
          throw new ChannelRejection('AUTHENTICATION_REQUIRED');
        const done = await effect(tx, staged);
        return { status: done.status, body: done.body };
      },
      this.clock,
      input.requestId,
    );
    return this.intakeResult(result, actor);
  }

  private async intakeResult(
    result: UnitOfWorkResult,
    actor: AttachmentActor,
  ): Promise<ChannelResult> {
    if (result.kind === 'REPLAY') {
      const active = await this.d.runner.read((tx) =>
        this.authorized(tx, actor),
      );
      if (!active) return problemResult('AUTHENTICATION_REQUIRED');
    }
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
