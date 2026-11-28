import type { PoolClient } from 'pg';
import type { PublishedRegistrationDocument } from './current-registration-documents.js';
import {
  decideAcceptanceAccess,
  isAcceptancePending,
  type AcceptanceAccessDecision,
  type AcceptedVersions,
  type PlayerOperation,
} from './player-acceptance-access.js';

interface CurrentSelection {
  termsVersionId: string;
  privacyVersionId: string;
}
interface CurrentLegalReader {
  requiresAcceptanceAfter(
    tx: PoolClient,
    type: PublishedRegistrationDocument['type'],
    acceptedVersionId: string,
    currentVersionId: string,
  ): Promise<boolean>;
  getCurrentSnapshot(tx: PoolClient): Promise<CurrentSelection | null>;
  getCurrentForShare(tx: PoolClient): Promise<CurrentSelection | null>;
  getPublishedDocument(
    tx: PoolClient,
    versionId: string,
  ): Promise<Pick<
    PublishedRegistrationDocument,
    'id' | 'type' | 'requiresAcceptance'
  > | null>;
}
interface AcceptanceHistoryReader {
  listOwned(
    tx: PoolClient,
    authenticatedPlayerId: string,
    limit?: number,
  ): Promise<{ items: readonly AcceptedVersions[] }>;
}

export type PlayerAcceptanceAccessResult =
  | AcceptanceAccessDecision
  | { ok: false; reason: 'LEGAL_CONFIGURATION_MISSING' };

export interface AcceptanceAccessOptions {
  /**
   * Commands (TransactionRunner.run) pass true after locking the account, so a
   * concurrent publication waits for the decision. Read-only views keep false.
   */
  lockCurrentDocuments?: boolean;
}

/** Public legal capability; receives the identity verified by security. */
export class PlayerAcceptanceAccessService {
  constructor(
    private readonly documents: CurrentLegalReader,
    private readonly acceptances: AcceptanceHistoryReader,
  ) {}

  async pending(
    tx: PoolClient,
    authenticatedPlayerId: string,
    options: AcceptanceAccessOptions = {},
  ): Promise<
    | { ok: true; pending: boolean }
    | { ok: false; reason: 'LEGAL_CONFIGURATION_MISSING' }
  > {
    const selection = options.lockCurrentDocuments
      ? await this.documents.getCurrentForShare(tx)
      : await this.documents.getCurrentSnapshot(tx);
    if (!selection) return { ok: false, reason: 'LEGAL_CONFIGURATION_MISSING' };
    const terms = await this.documents.getPublishedDocument(
      tx,
      selection.termsVersionId,
    );
    const privacy = await this.documents.getPublishedDocument(
      tx,
      selection.privacyVersionId,
    );
    if (terms?.type !== 'TERMINOS' || privacy?.type !== 'AVISO_PRIVACIDAD')
      return { ok: false, reason: 'LEGAL_CONFIGURATION_MISSING' };
    const { items } = await this.acceptances.listOwned(
      tx,
      authenticatedPlayerId,
      1,
    );
    const latest = items[0] ?? null;
    const currentPending = isAcceptancePending(
      {
        terms: { id: terms.id, requiresAcceptance: terms.requiresAcceptance },
        privacy: {
          id: privacy.id,
          requiresAcceptance: privacy.requiresAcceptance,
        },
      },
      latest,
    );
    if (currentPending || !latest) return { ok: true, pending: true };
    for (const [document, acceptedId] of [
      [terms, latest.terminosVersionId],
      [privacy, latest.avisoVersionId],
    ] as const) {
      if (
        document.id.toLowerCase() !== acceptedId.toLowerCase() &&
        (await this.documents.requiresAcceptanceAfter(
          tx,
          document.type,
          acceptedId,
          document.id,
        ))
      )
        return { ok: true, pending: true };
    }
    return { ok: true, pending: false };
  }

  async authorize(
    tx: PoolClient,
    authenticatedPlayerId: string,
    operation: PlayerOperation,
    options: AcceptanceAccessOptions = {},
  ): Promise<PlayerAcceptanceAccessResult> {
    if (operation === 'ONGOING_ATTEMPT') return { ok: true };
    const status = await this.pending(tx, authenticatedPlayerId, options);
    if (!status.ok) return status;
    return decideAcceptanceAccess(status.pending, operation);
  }
}
