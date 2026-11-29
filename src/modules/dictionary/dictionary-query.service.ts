import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { DictionaryCursorProtection } from './dictionary-cursor.js';
import { parseDictionaryQuery } from './dictionary-query.js';
import {
  DictionaryPositionError,
  type DictionaryFilters,
  type DictionaryPosition,
  type UnlockedTerm,
} from './repositories/dictionary-read.repository.js';

export interface DictionaryPage {
  items: UnlockedTerm[];
  nextCursor: string | null;
}
export type ListTermsResult =
  | { kind: 'page'; page: DictionaryPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };
export type GetTermResult =
  | { kind: 'term'; term: UnlockedTerm }
  | {
      kind: 'rejected';
      code: 'RESOURCE_NOT_FOUND' | 'AUTHENTICATION_REQUIRED';
    };

/** Exactly the published fields of the contract, nothing else from the row. */
export function projectTerm(term: UnlockedTerm): UnlockedTerm {
  return {
    id: term.id,
    nombre: term.nombre,
    categoria: term.categoria,
    definicion: term.definicion,
    ejemplo: term.ejemplo,
    fuenteUrl: term.fuenteUrl,
  };
}

export interface DictionaryQueryDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  management: {
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  dictionary: {
    list(
      tx: PoolClient,
      playerId: string,
      filters: DictionaryFilters,
      limit: number,
      after?: DictionaryPosition,
    ): Promise<{
      items: UnlockedTerm[];
      nextPosition: DictionaryPosition | null;
    }>;
    get(
      tx: PoolClient,
      playerId: string,
      termId: string,
    ): Promise<UnlockedTerm | null>;
  };
  cursors: DictionaryCursorProtection;
  clock?: () => Date;
}

/**
 * Read-only dictionary of the caller. One read transaction per request: the
 * session check, the anchor lookup and the page share its snapshot. The
 * snapshot covers one request, not a whole paginated navigation.
 */
export class DictionaryQueryService {
  constructor(private readonly d: DictionaryQueryDependencies) {}

  private sessionActive(tx: PoolClient, player: VerifiedPlayer) {
    return this.d.management.isOwnedActive(
      tx,
      player.accountId,
      player.sessionId,
      (this.d.clock ?? (() => new Date()))(),
    );
  }

  async list(
    player: VerifiedPlayer,
    query: Record<string, unknown>,
  ): Promise<ListTermsResult> {
    const parsed = parseDictionaryQuery(query);
    if (!parsed.ok) return { kind: 'rejected', code: parsed.reason };
    const { filters, limit, cursor } = parsed.value;
    const binding = { accountId: player.accountId, filters };
    let after: DictionaryPosition | undefined;
    if (cursor !== undefined) {
      const decoded = this.d.cursors.decode(cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = decoded.position;
    }
    return this.d.runner.read(async (tx): Promise<ListTermsResult> => {
      if (!(await this.sessionActive(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      try {
        const page = await this.d.dictionary.list(
          tx,
          player.accountId,
          filters,
          limit,
          after,
        );
        return {
          kind: 'page',
          page: {
            items: page.items.map(projectTerm),
            nextCursor: page.nextPosition
              ? this.d.cursors.encode(page.nextPosition, binding)
              : null,
          },
        };
      } catch (error) {
        // Only an anchor that is no longer valid is the client's problem.
        if (error instanceof DictionaryPositionError)
          return { kind: 'rejected', code: 'INVALID_CURSOR' };
        throw error;
      }
    });
  }

  async get(player: VerifiedPlayer, termId: string): Promise<GetTermResult> {
    return this.d.runner.read(async (tx): Promise<GetTermResult> => {
      if (!(await this.sessionActive(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const term = await this.d.dictionary.get(tx, player.accountId, termId);
      return term
        ? { kind: 'term', term: projectTerm(term) }
        : { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    });
  }
}
