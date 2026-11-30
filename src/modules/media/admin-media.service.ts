import { createHash, randomUUID } from 'node:crypto';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type {
  AdminWriteExecutor,
  AdminWriteRejectionCode,
  ProblemDetailError,
} from '../security/admin-write-executor.js';
import { runAdminWrite } from '../security/admin-write-service.js';
import type { WritableObjectStorage } from '../system/object-storage.port.js';
import {
  MediaRejected,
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

export class AdminMediaService {
  private readonly clock: () => Date;

  constructor(private readonly d: AdminMediaDependencies) {
    this.clock = d.clock ?? (() => new Date());
  }

  /**
   * The image is decoded and re-encoded before anything is claimed, so a
   * rejected file leaves no trace. The object is written inside the claimed
   * write: a replay never writes a second binary. When the change rolls back
   * for a certain reason the binary is deleted; when the outcome of the commit
   * is unknown it is kept, because the row may exist.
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
    const objectKey = `${storage.prefix}media/${randomUUID()}`;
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
            try {
              return {
                kind: 'saved',
                value: await this.d.media.insert(tx, {
                  objectKey,
                  uso: input.uso,
                  contentType: image.contentType,
                  bytes: image.bytes.length,
                  width: image.width,
                  height: image.height,
                  sha256: image.sha256,
                }),
              };
            } catch (error) {
              await this.discard(storage, objectKey);
              throw error;
            }
          },
          project: (row) => project(row) as unknown as never,
        },
      );
      return result;
    } catch (error) {
      if (error instanceof MediaStorageFailed) return { kind: 'unavailable' };
      throw error;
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

  private async discard(storage: WritableObjectStorage, key: string) {
    try {
      await storage.delete(key);
    } catch {
      // The unreferenced binary has no row; it is private and never served.
    }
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
