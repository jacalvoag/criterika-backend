import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { administratorStillAuthorized } from '../security/admin-revalidation.js';
import type { ActiveSessionLookup } from '../security/admin-revalidation.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import {
  authorizePrivacyAdministrator,
  PrivacyOperationError,
} from '../../operations/privacy/admin-authorization.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { MediaObjects } from './media-objects.port.js';
import type { AdminReadableMedia } from './repositories/player-media.repository.js';

export type AdminMediaRejection =
  | 'AUTHENTICATION_REQUIRED'
  | 'REAUTHENTICATION_REQUIRED'
  | 'RESOURCE_NOT_FOUND'
  | 'SERVICE_UNAVAILABLE';

export type AdminMediaReadResult =
  | { kind: 'media'; contentType: string; data: Buffer }
  | { kind: 'rejected'; code: AdminMediaRejection };

export interface AdminProtectedMediaDependencies {
  runner: {
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  sessions: ActiveSessionLookup;
  media: {
    findAdminReadable(
      tx: PoolClient,
      mediaId: string,
    ): Promise<AdminReadableMedia | null>;
    recordEvidenceAccess(
      tx: PoolClient,
      holderId: string,
      caseId: string,
    ): Promise<void>;
  };
  objects: MediaObjects | null;
  clock?: () => Date;
}

const EVIDENCE_ACCESS_REASON =
  'Consulta de evidencia aportada a una solicitud de privacidad.';

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();

class Denied extends Error {
  constructor(readonly code: AdminMediaRejection) {
    super(code);
  }
}

/**
 * GET /media/{mediaId} for administrators. The right depends on the use of the
 * file, never on the session alone:
 *
 * - Content media (card, stage and unit images) needs ADMIN_MANAGE.
 * - Evidence of a privacy case needs ADMIN_PRIVACY and an identity confirmed
 *   in the last five minutes, exactly as the other personal-data reads of the
 *   case. When the case has a holder with an account, the access is recorded in
 *   the audit trail in the same transaction, before any byte is read.
 * - Avatars and every other use are not readable here.
 *
 * Session and permission are verified before and after the storage wait; the
 * second check records nothing, so one read leaves one trace.
 */
export class AdminProtectedMediaService {
  constructor(private readonly d: AdminProtectedMediaDependencies) {}

  private get clock() {
    return this.d.clock ?? (() => new Date());
  }

  async read(
    admin: VerifiedAdmin,
    input: { mediaId: string; requestId: string },
  ): Promise<AdminMediaReadResult> {
    const objects = this.d.objects;
    if (!objects) return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
    const mediaId = input.mediaId.toLowerCase();
    const first = await this.authorize(admin, input.requestId, mediaId, true);
    if (first.kind === 'rejected') return first;
    let data: Buffer;
    try {
      data = await objects.read(first.media.objectKey);
    } catch {
      return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
    }
    if (
      data.length !== first.media.bytes ||
      !sha256(data).equals(first.media.sha256)
    )
      throw new Error('MEDIA_INTEGRITY');
    const again = await this.authorize(admin, input.requestId, mediaId, false);
    if (again.kind === 'rejected') return again;
    return { kind: 'media', contentType: first.media.contentType, data };
  }

  private async authorize(
    admin: VerifiedAdmin,
    requestId: string,
    mediaId: string,
    record: boolean,
  ): Promise<
    | { kind: 'found'; media: AdminReadableMedia }
    | { kind: 'rejected'; code: AdminMediaRejection }
  > {
    const context: TransactionContext = {
      requestId,
      tipo: 'ADMINISTRADOR',
      actorId: admin.accountId,
      motivo: EVIDENCE_ACCESS_REASON,
    };
    try {
      return await this.d.runner.run(context, async (tx) => {
        if (
          !(await administratorStillAuthorized(
            tx,
            admin,
            this.d.sessions,
            this.clock,
          ))
        )
          throw new Denied('AUTHENTICATION_REQUIRED');
        const media = await this.d.media.findAdminReadable(tx, mediaId);
        if (!media) throw new Denied('RESOURCE_NOT_FOUND');
        if (media.use === 'EVIDENCIA_PRIVACIDAD') {
          if (!admin.permissions.includes('ADMIN_PRIVACY'))
            throw new Denied('RESOURCE_NOT_FOUND');
          await authorizePrivacyAdministrator(tx, admin, this.clock);
          if (record && media.holderId && media.caseId)
            await this.d.media.recordEvidenceAccess(
              tx,
              media.holderId,
              media.caseId,
            );
        } else if (!admin.permissions.includes('ADMIN_MANAGE')) {
          throw new Denied('RESOURCE_NOT_FOUND');
        }
        return { kind: 'found', media } as const;
      });
    } catch (error) {
      if (error instanceof Denied)
        return { kind: 'rejected', code: error.code };
      if (error instanceof PrivacyOperationError) {
        if (error.code === 'RECENT_AUTHENTICATION_REQUIRED')
          return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
        if (error.code === 'OPERATION_FORBIDDEN')
          return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
      }
      throw error;
    }
  }
}
