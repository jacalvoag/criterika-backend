import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { JsonValue } from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { inspectImage } from './image-sanitizer.js';
import type { MediaObjects } from './media-objects.port.js';
import type {
  MediaInfoView,
  NewAvatarFile,
  ReadableMedia,
} from './repositories/player-media.repository.js';

/** Route of the idempotency scope; the owner is always the verified account. */
export const AVATAR_ROUTE = '/api/v1/me/avatar';
/** OpenAPI `x-contract-decisions.defaultsTecnicos.avatarMaxBytes`. */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
/** The object write is bounded while it holds the reservation lock. */
export const AVATAR_PUT_TIMEOUT_MS = 20_000;
/**
 * An abandoned reservation waits this long before the deletion worker may
 * take it. Longer than the PUT timeout, as in A6: a write the storage still
 * holds cannot land after the cleanup.
 */
export const AVATAR_ABANDON_GRACE_MS = 5 * 60_000;

export type MediaRejectionCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'RESOURCE_NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'STATE_CONFLICT'
  | 'SERVICE_UNAVAILABLE';

export interface FieldError {
  path: string;
  code: string;
  message: string;
}
type Rejected = {
  kind: 'rejected';
  code: MediaRejectionCode;
  errors?: FieldError[];
};

interface AvatarIdentity {
  cuentaId: string;
  sesionId: string;
  metodo: 'PUT' | 'DELETE';
  ruta: string;
  clave: string;
}

export interface PlayerMediaDependencies {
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
  };
  idempotency: {
    claim(
      client: PoolClient,
      identity: AvatarIdentity,
      body: unknown,
      now: Date,
      clock?: () => Date,
    ): Promise<IdempotencyClaim>;
    probe(
      client: PoolClient,
      identity: AvatarIdentity,
      body: unknown,
      now: Date,
      clock?: () => Date,
    ): Promise<
      Exclude<IdempotencyClaim, { kind: 'NEW' }> | { kind: 'UNKNOWN' }
    >;
    confirm(
      client: PoolClient,
      id: string,
      codigoHttp: number,
      respuesta: JsonValue,
    ): Promise<void>;
  };
  media: {
    stageAvatar(
      tx: PoolClient,
      ownerId: string,
      file: NewAvatarFile,
    ): Promise<MediaInfoView>;
    lockReservation(
      tx: PoolClient,
      ownerId: string,
      fileId: string,
      objectKey: string,
    ): Promise<boolean>;
    abandonAvatar(
      tx: PoolClient,
      ownerId: string,
      fileId: string,
      notBefore: Date,
    ): Promise<void>;
    activateAvatar(
      tx: PoolClient,
      ownerId: string,
      fileId: string,
      now: Date,
    ): Promise<'ACTIVATED' | 'GONE'>;
    removeAvatar(tx: PoolClient, ownerId: string, now: Date): Promise<boolean>;
    findReadable(
      tx: PoolClient,
      actorId: string,
      mediaId: string,
    ): Promise<ReadableMedia | null>;
  };
  objects: MediaObjects | null;
  clock?: () => Date;
  /** Opaque part of the object key; never derived from user data. */
  newObjectId?: () => string;
}

class Rejection extends Error {
  constructor(readonly code: MediaRejectionCode) {
    super(code);
  }
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();

const IMAGE_ERRORS: Record<
  'INVALID_IMAGE' | 'DIMENSIONS_EXCEEDED',
  FieldError
> = {
  INVALID_IMAGE: {
    path: 'archivo',
    code: 'IMAGE_INVALID',
    message: 'La imagen está dañada o no se puede procesar.',
  },
  DIMENSIONS_EXCEEDED: {
    path: 'archivo',
    code: 'IMAGE_DIMENSIONS_EXCEEDED',
    message: 'La imagen supera 4096 x 4096 píxeles.',
  },
};

/**
 * Own avatar (PUT and DELETE /me/avatar) and protected media reads
 * (GET /media/{mediaId}). The binary is inspected and normalized before
 * anything is stored. SQL and storage are not one transaction:
 *
 * 1. The idempotency key is resolved first. A known key (replay, reuse with
 *    another file, in progress) answers without a reservation or a write.
 * 2. An unknown key commits a reservation row with the object key, so any
 *    object whose outcome is uncertain stays locatable by the cleanup.
 * 3. The transaction that claims the key locks the reservation, checks the
 *    session again with a new instant, writes the object, activates the file
 *    and stores the answer. A concurrent twin waits on the claim and replays
 *    instead of writing; a reservation maintenance already retired is never
 *    written.
 * 4. Unless the upload was confirmed, the reservation is handed to cleanup.
 */
export class PlayerMediaService {
  constructor(private readonly d: PlayerMediaDependencies) {}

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

  private context(player: VerifiedPlayer, requestId: string) {
    return {
      requestId,
      tipo: 'JUGADOR',
      actorId: player.accountId,
    } as const;
  }

  async replaceAvatar(
    player: VerifiedPlayer,
    input: { upload: Buffer; key: string; requestId: string },
  ): Promise<
    { kind: 'replaced'; media: MediaInfoView; replayed: boolean } | Rejected
  > {
    const image = await inspectImage(input.upload);
    if (!image.ok)
      return image.reason === 'UNSUPPORTED_TYPE'
        ? { kind: 'rejected', code: 'UNSUPPORTED_MEDIA_TYPE' }
        : {
            kind: 'rejected',
            code: 'VALIDATION_FAILED',
            errors: [IMAGE_ERRORS[image.reason]],
          };
    const objects = this.d.objects;
    if (!objects) return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
    const file: NewAvatarFile = {
      objectKey: `${objects.prefix}media/avatar/${(this.d.newObjectId ?? randomUUID)()}`,
      contentType: image.contentType,
      bytes: image.data.length,
      width: image.width,
      height: image.height,
      sha256: sha256(image.data),
    };
    const body = { archivoSha256: sha256(input.upload).toString('hex') };
    const intent = await this.reserve(player, input, body, file);
    if (intent.kind !== 'staged') return this.finish(intent);
    const staged = intent.media;
    let confirmed = false;
    try {
      const result = await this.idempotent(
        player,
        'PUT',
        input,
        body,
        async (tx) => {
          // The key is claimed: a replay or a concurrent twin never gets here.
          // The reservation stays locked until the commit, so the sweep skips
          // it; if maintenance already retired it, nothing is written.
          if (
            !(await this.d.media.lockReservation(
              tx,
              player.accountId,
              staged.id,
              file.objectKey,
            ))
          )
            throw new Rejection('STATE_CONFLICT');
          // That lock can wait: check the session again with a new instant.
          if (!(await this.active(tx, player)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          try {
            await objects.put(
              file.objectKey,
              image.data,
              image.contentType,
              AbortSignal.timeout(AVATAR_PUT_TIMEOUT_MS),
            );
          } catch {
            throw new Rejection('SERVICE_UNAVAILABLE');
          }
          const activated = await this.d.media.activateAvatar(
            tx,
            player.accountId,
            staged.id,
            this.clock(),
          );
          if (activated !== 'ACTIVATED') throw new Rejection('STATE_CONFLICT');
          return { status: 200, body: staged };
        },
      );
      confirmed = result.kind === 'done' && !result.replayed;
      return this.finish(result);
    } finally {
      if (!confirmed) await this.abandon(player, input.requestId, staged.id);
    }
  }

  /**
   * Best effort. Only a reservation still `REGISTRADO` moves, so a confirmed
   * avatar whose COMMIT answer was lost is kept. When this fails the row stays
   * `REGISTRADO` with its object key and the retention sweep takes it.
   */
  private async abandon(
    player: VerifiedPlayer,
    requestId: string,
    fileId: string,
  ) {
    try {
      await this.d.runner.run(this.context(player, requestId), (tx) =>
        this.d.media.abandonAvatar(
          tx,
          player.accountId,
          fileId,
          new Date(this.clock().getTime() + AVATAR_ABANDON_GRACE_MS),
        ),
      );
    } catch {
      // The stale-reservation sweep is the backstop.
    }
  }

  private finish(
    result: { kind: 'done'; body: unknown; replayed: boolean } | Rejected,
  ): { kind: 'replaced'; media: MediaInfoView; replayed: boolean } | Rejected {
    return result.kind === 'done'
      ? {
          kind: 'replaced',
          media: result.body as MediaInfoView,
          replayed: result.replayed,
        }
      : result;
  }

  /**
   * Resolves the intention before anything is reserved or written: a known
   * key answers here (replay, reuse with another file, in progress, expired)
   * and creates no reservation. Only an unknown key registers the reservation
   * that keeps the object locatable, in the same transaction and under the
   * same account lock.
   */
  private async reserve(
    player: VerifiedPlayer,
    input: { key: string; requestId: string },
    body: unknown,
    file: NewAvatarFile,
  ): Promise<
    | { kind: 'staged'; media: MediaInfoView }
    | { kind: 'done'; body: unknown; replayed: boolean }
    | Rejected
  > {
    try {
      return await this.d.runner.run(
        this.context(player, input.requestId),
        async (tx) => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          const known = await this.d.idempotency.probe(
            tx,
            this.identity(player, 'PUT', input.key),
            body,
            this.clock(),
            this.clock,
          );
          if (!(await this.active(tx, player)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (known.kind !== 'UNKNOWN') return this.recognized(known);
          const media = await this.d.media.stageAvatar(
            tx,
            player.accountId,
            file,
          );
          return { kind: 'staged', media } as const;
        },
      );
    } catch (error) {
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }

  private identity(
    player: VerifiedPlayer,
    method: 'PUT' | 'DELETE',
    key: string,
  ): AvatarIdentity {
    return {
      cuentaId: player.accountId,
      sesionId: player.sessionId,
      metodo: method,
      ruta: AVATAR_ROUTE,
      clave: key,
    };
  }

  /** A key that already exists never starts the effect again. */
  private recognized(claim: Exclude<IdempotencyClaim, { kind: 'NEW' }>): {
    kind: 'done';
    body: unknown;
    replayed: true;
  } {
    if (claim.kind === 'REPLAY')
      return { kind: 'done', body: claim.respuesta, replayed: true };
    if (claim.kind === 'MISMATCH')
      throw new Rejection('IDEMPOTENCY_KEY_REUSED');
    if (claim.kind === 'IN_PROGRESS')
      throw new Rejection('REQUEST_IN_PROGRESS');
    throw new Rejection('STATE_CONFLICT');
  }

  async removeAvatar(
    player: VerifiedPlayer,
    input: { key: string; requestId: string },
  ): Promise<{ kind: 'removed'; replayed: boolean } | Rejected> {
    const result = await this.idempotent(
      player,
      'DELETE',
      input,
      {},
      async (tx) => {
        await this.d.media.removeAvatar(tx, player.accountId, this.clock());
        return { status: 204, body: null };
      },
    );
    return result.kind === 'done'
      ? { kind: 'removed', replayed: result.replayed }
      : result;
  }

  async read(
    player: VerifiedPlayer,
    mediaId: string,
  ): Promise<{ kind: 'media'; contentType: string; data: Buffer } | Rejected> {
    const objects = this.d.objects;
    if (!objects) return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
    const found = await this.readable(player, mediaId);
    if (found.kind === 'rejected') return found;
    let data: Buffer;
    try {
      data = await objects.read(found.media.objectKey);
    } catch {
      return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
    }
    if (
      data.length !== found.media.bytes ||
      !sha256(data).equals(found.media.sha256)
    )
      throw new Error('MEDIA_INTEGRITY');
    // The right is checked again with a new instant after the storage wait.
    const again = await this.readable(player, mediaId);
    if (again.kind === 'rejected') return again;
    return { kind: 'media', contentType: found.media.contentType, data };
  }

  private readable(
    player: VerifiedPlayer,
    mediaId: string,
  ): Promise<{ kind: 'found'; media: ReadableMedia } | Rejected> {
    return this.d.runner.read(async (tx) => {
      if (!(await this.active(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const media = await this.d.media.findReadable(
        tx,
        player.accountId,
        mediaId.toLowerCase(),
      );
      return media
        ? ({ kind: 'found', media } as const)
        : ({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' } as const);
    });
  }

  /**
   * Same order as the other player writers: account and session locks, key
   * claim, session check, effect, session check again with a later instant,
   * then the stored answer.
   */
  private async idempotent(
    player: VerifiedPlayer,
    method: 'PUT' | 'DELETE',
    input: { key: string; requestId: string },
    body: unknown,
    effect: (tx: PoolClient) => Promise<{ status: number; body: unknown }>,
  ): Promise<{ kind: 'done'; body: unknown; replayed: boolean } | Rejected> {
    try {
      return await this.d.runner.run(
        this.context(player, input.requestId),
        async (tx) => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          const claim = await this.d.idempotency.claim(
            tx,
            this.identity(player, method, input.key),
            body,
            this.clock(),
            this.clock,
          );
          if (!(await this.active(tx, player)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          if (claim.kind !== 'NEW') return this.recognized(claim);
          const result = await effect(tx);
          if (!(await this.active(tx, player)))
            throw new Rejection('AUTHENTICATION_REQUIRED');
          await this.d.idempotency.confirm(
            tx,
            claim.id,
            result.status,
            result.body as JsonValue,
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
