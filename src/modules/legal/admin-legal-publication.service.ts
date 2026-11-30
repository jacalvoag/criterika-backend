import type { PoolClient } from 'pg';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { runSensitiveAdminWrite } from '../security/admin-sensitive-write.js';
import type {
  AdminWriteExecutor,
  AdminWriteRejectionCode,
  ProblemDetailError,
} from '../security/admin-write-executor.js';
import {
  projectAdminLegalDocument,
  type AdminLegalDocumentView,
} from './admin-legal-view.js';
import type { PostgresLegalPublicationRepository } from './repositories/legal-publication.repository.js';

export interface AdminLegalPublicationDependencies {
  executor: AdminWriteExecutor;
  publication: Pick<PostgresLegalPublicationRepository, 'publish'>;
  identity: {
    identityConfirmedAt(
      tx: PoolClient,
      sessionId: string,
    ): Promise<Date | null>;
  };
  clock?: () => Date;
}

export type LegalPublicationResult =
  | {
      kind: 'saved';
      status: number;
      body: AdminLegalDocumentView | null;
      replayed: boolean;
    }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

/**
 * Publishes a legal draft and makes it the current one of its type, keeping
 * the earlier versions. Whether it demands a new acceptance is decided by the
 * repository from the kind of change, never by the request. Nobody accepts on
 * behalf of a user: only the document changes. The administrator confirmed
 * their identity within the last five minutes, checked again after the locks
 * the repository waits for (the legal advisory lock and the document rows).
 */
export class AdminLegalPublicationService {
  constructor(private readonly d: AdminLegalPublicationDependencies) {}

  publish(
    admin: VerifiedAdmin,
    input: {
      id: string;
      key: string;
      requestId: string;
      expectedVersion: bigint;
      motivo: string;
    },
  ): Promise<LegalPublicationResult> {
    const clock = this.d.clock ?? (() => new Date());
    return runSensitiveAdminWrite<AdminLegalDocumentView>(
      this.d.executor,
      admin,
      { identity: this.d.identity, clock },
      {
        method: 'POST',
        route: `/api/v1/admin/legal/documents/${input.id}/publish`,
        key: input.key,
        requestId: input.requestId,
        motivo: input.motivo,
        fingerprint: {
          motivo: input.motivo,
          version: String(input.expectedVersion),
        },
        status: 200,
        run: async (tx, _at, recheck) => {
          const result = await this.d.publication.publish(
            tx,
            input.id,
            input.expectedVersion,
            undefined,
            clock,
          );
          switch (result.kind) {
            case 'saved': {
              // The repository waited on locks: the confirmation must still be recent.
              if (!(await recheck()))
                return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
              return {
                kind: 'saved',
                value: projectAdminLegalDocument(result.document),
              };
            }
            case 'not_found':
              return { kind: 'not_found' };
            case 'version_conflict':
              return { kind: 'version_conflict' };
            case 'legal_configuration_missing':
              return { kind: 'rejected', code: 'LEGAL_CONFIGURATION_MISSING' };
            case 'invalid_purposes':
              return {
                kind: 'invalid',
                errors: [
                  {
                    path: '/finalidades',
                    code: 'PURPOSES_REQUIRED',
                    message:
                      'Un aviso de privacidad se publica con al menos una finalidad.',
                  },
                ],
              };
            case 'already_published':
            case 'version_label_conflict':
            case 'invalid_acceptance_policy':
              return { kind: 'state_conflict' };
          }
        },
      },
    );
  }
}
