import { createHash, randomUUID } from 'node:crypto';
import { administratorStillAuthorized } from '../security/admin-revalidation.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type {
  AdminWriteDependencies,
  AdminWriteExecutor,
  AdminWriteRejectionCode,
  ProblemDetailError,
} from '../security/admin-write-executor.js';
import { runAdminWrite } from '../security/admin-write-service.js';
import type { WritableObjectStorage } from '../system/object-storage.port.js';
import {
  MediaRejected,
  type ProcessedImage,
  type MediaImageProcessor,
  type MediaRejectionCode,
} from './media-image-processor.js';
import type {
  MediaRow,
  MediaUse,
  PostgresAdminMediaRepository,
} from './repositories/admin-media.repository.js';

/** Injection token of the private object storage used for content media. */
export const MEDIA_OBJECT_STORAGE = Symbol('MEDIA_OBJECT_STORAGE');

export interface MediaView {
  id: string;
  tipoContenido: string;
  bytes: number;
  creadoEn: string;
  ancho: number | null;
  alto: number | null;
}

export type MediaWriteResult =
  | { kind: 'saved'; status: number; body: MediaView | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode | MediaRejectionCode;
      errors?: readonly ProblemDetailError[];
    }
  | { kind: 'unavailable' };

export interface AdminMediaDependencies {
  executor: AdminWriteExecutor;
  runner: AdminWriteDependencies['runner'];
  sessions: AdminWriteDependencies['sessions'];
  media: PostgresAdminMediaRepository;
  processor: MediaImageProcessor;
  /** Absent when no private bucket is configured: uploads answer 503. */
  storage: WritableObjectStorage | undefined;
  clock?: () => Date;
}

/** The bucket did not accept or confirm the object. */
class MediaStorageFailed extends Error {}

const project = (row: MediaRow): MediaView => ({
  id: row.id,
  tipoContenido: row.tipoContenido,
  bytes: row.bytes,
  creadoEn: row.creadoEn.toISOString(),
  ancho: row.ancho,
  alto: row.alto,
});

const PUT_TIMEOUT_MS = 20_000;
/** Longer than the PUT timeout: a request the storage still holds cannot land after the cleanup. */
const ABANDON_GRACE_MS = 5 * 60_000;

export class AdminMediaService {
  private readonly clock: () => Date;

  constructor(private readonly d: AdminMediaDependencies) {
    this.clock = d.clock ?? (() => new Date());
  }

  /**
   * The image is decoded and re-encoded before anything is recorded, so a
   * rejected file leaves no trace. Then:
   *
   * 1. A `REGISTRADO` row with the object key is committed. It is the durable
   *    intent: whatever happens next, the retention cycle finds the object
   *    through it (a crash, a PUT whose answer was lost, a failed cleanup).
   * 2. With the idempotency key claimed, in one transaction: the reservation
   *    is locked and checked (still `REGISTRADO`, same key; the sweep skips a
   *    locked row), authorization is checked again, the object is written and
   *    the row activated. If maintenance already took the reservation nothing
   *    is written. A replay never writes a second binary.
   * 3. Unless the upload was confirmed, the reservation is handed to the
   *    retention cycle. That update only touches `REGISTRADO`, so it cannot
   *    retire a file whose COMMIT succeeded without us hearing about it.
   */
  async upload(
    admin: VerifiedAdmin,
    input: { uso: MediaUse; file: Buffer; key: string; requestId: string },
  ): Promise<MediaWriteResult> {
    const storage = this.d.storage;
    if (!storage) return { kind: 'unavailable' };
    let image;
    try {
      image = await this.d.processor.process(input.file);
    } catch (error) {
      if (!(error instanceof MediaRejected)) throw error;
      return {
        kind: 'rejected',
        code: error.code,
        errors: [
          {
            path: 'archivo',
            code: error.reason,
            message: MESSAGES[error.reason] ?? 'La imagen no es válida.',
          },
        ],
      };
    }
    const id = randomUUID();
    const objectKey = `${storage.prefix}media/${id}`;
    if (
      !(await this.reserve(admin, input.requestId, {
        id,
        objectKey,
        image,
        uso: input.uso,
      }))
    )
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    let confirmed = false;
    try {
      const result = await runAdminWrite<MediaRow, MediaView>(
        this.d.executor,
        admin,
        {
          method: 'POST',
          route: '/api/v1/admin/media',
          key: input.key,
          requestId: input.requestId,
          fingerprint: {
            uso: input.uso,
            sha256: createHash('sha256').update(input.file).digest('hex'),
          },
          status: 201,
          run: async (tx) => {
            // The reservation is held from here to the commit: the sweep skips
            // it, and if maintenance already took it nothing is written.
            if (!(await this.d.media.lockReservation(tx, id, objectKey)))
              return { kind: 'state_conflict' };
            // The wait for that lock can be long: authorize again with a new clock.
            if (
              !(await administratorStillAuthorized(
                tx,
                admin,
                this.d.sessions,
                this.clock,
              ))
            )
              return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
            try {
              await storage.put(
                objectKey,
                image.bytes,
                image.contentType,
                AbortSignal.timeout(PUT_TIMEOUT_MS),
              );
            } catch {
              throw new MediaStorageFailed();
            }
            const row = await this.d.media.activate(tx, id);
            return row
              ? { kind: 'saved', value: row }
              : { kind: 'state_conflict' };
          },
          project: (row) => project(row) as unknown as never,
        },
      );
      confirmed = result.kind === 'saved' && !result.replayed;
      return result;
    } catch (error) {
      if (error instanceof MediaStorageFailed) return { kind: 'unavailable' };
      throw error;
    } finally {
      if (!confirmed) await this.abandon(admin, input.requestId, id);
    }
  }

  private async reserve(
    admin: VerifiedAdmin,
    requestId: string,
    r: {
      id: string;
      objectKey: string;
      image: ProcessedImage;
      uso: MediaUse;
    },
  ): Promise<boolean> {
    const clock = this.clock;
    return this.d.runner.run(
      {
        tipo: 'ADMINISTRADOR',
        actorId: admin.accountId,
        requestId,
        motivo: 'Reservar la carga de un medio.',
      },
      async (tx) => {
        if (
          !(await administratorStillAuthorized(
            tx,
            admin,
            this.d.sessions,
            clock,
          ))
        )
          return false;
        await this.d.media.reserve(tx, {
          id: r.id,
          objectKey: r.objectKey,
          uso: r.uso,
          contentType: r.image.contentType,
          bytes: r.image.bytes.length,
          width: r.image.width,
          height: r.image.height,
          sha256: r.image.sha256,
        });
        return true;
      },
    );
  }

  /** Best effort: when it fails the sweep of stale reservations is the backstop. */
  private async abandon(admin: VerifiedAdmin, requestId: string, id: string) {
    try {
      await this.d.runner.run(
        {
          tipo: 'ADMINISTRADOR',
          actorId: admin.accountId,
          requestId,
          motivo: 'Descartar una carga de medio no confirmada.',
        },
        (tx) =>
          this.d.media.abandon(
            tx,
            id,
            new Date(this.clock().getTime() + ABANDON_GRACE_MS),
          ),
      );
    } catch {
      // The reservation stays REGISTRADO and the stale-reservation sweep takes it.
    }
  }

  async remove(
    admin: VerifiedAdmin,
    input: { id: string; key: string; requestId: string },
  ): Promise<MediaWriteResult> {
    return runAdminWrite<never, MediaView>(this.d.executor, admin, {
      method: 'DELETE',
      route: `/api/v1/admin/media/${input.id}`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { id: input.id },
      status: 204,
      run: async (tx) => {
        if (!(await this.d.media.lockDeletable(tx, input.id)))
          return { kind: 'not_found' };
        if (await this.d.media.isReferenced(tx, input.id))
          return { kind: 'rejected', code: 'MEDIA_IN_USE' };
        await this.d.media.scheduleDeletion(tx, input.id, this.clock());
        return { kind: 'deleted' };
      },
      project: () => ({}),
    });
  }
}

const MESSAGES: Record<string, string> = {
  MEDIA_EMPTY: 'El archivo está vacío.',
  MEDIA_TOO_LARGE: 'La imagen supera 5 MiB.',
  MEDIA_TYPE_UNSUPPORTED: 'Solo se admiten PNG, JPEG y WebP.',
  MEDIA_ANIMATED: 'No se admiten imágenes animadas.',
  MEDIA_DIMENSIONS: 'La imagen supera 4096 píxeles por lado.',
  MEDIA_CORRUPT: 'La imagen está dañada o no se puede leer.',
};
