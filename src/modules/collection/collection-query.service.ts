import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  CollectionCursorProtection,
  type CollectionPosition,
} from './collection-cursor.js';
import { parseCollectionQuery } from './collection-query.js';
import type { projectCard } from './repositories/collection-card.reader.js';
import { CollectionPositionError } from './repositories/collection-read.repository.js';

/** What the repository returns for one card. */
export type OwnedCard = ReturnType<typeof projectCard>;

/** CardView and EvolutionView of the contract, as projected by the repository. */
export interface CardViewData {
  id: string;
  unidadId: string;
  nombre: string;
  descripcion: string;
  obtenida: boolean;
  imagenBaseMediaId: string | null;
  etapaActual: number;
  evoluciones: {
    etapa: number;
    costoGemas: number;
    obtenida: boolean;
    disponible: boolean;
    imagenMediaId: string | null;
  }[];
}
export interface CollectionPage {
  items: CardViewData[];
  nextCursor: string | null;
}
export type ListCardsResult =
  | { kind: 'page'; page: CollectionPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };
export type GetCardResult =
  | { kind: 'card'; card: CardViewData }
  | {
      kind: 'rejected';
      code: 'RESOURCE_NOT_FOUND' | 'AUTHENTICATION_REQUIRED';
    };

/** Exactly the fields of CardView and EvolutionView, nothing else from the row. */
export function projectCardView(card: OwnedCard): CardViewData {
  if (card.nombre === null || card.descripcion === null)
    throw new PersistenceInvariantError('Carta publicada incompleta.');
  return {
    id: card.id,
    unidadId: card.unidadId,
    nombre: card.nombre,
    descripcion: card.descripcion,
    obtenida: card.obtenida,
    imagenBaseMediaId: card.imagenBaseMediaId,
    etapaActual: card.etapaActual,
    evoluciones: card.evoluciones.map((e) => ({
      etapa: e.etapa,
      costoGemas: e.costoGemas,
      obtenida: e.obtenida,
      disponible: e.disponible,
      imagenMediaId: e.imagenMediaId,
    })),
  };
}

export interface CollectionQueryDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  management: {
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  collection: {
    listOwned(
      tx: PoolClient,
      playerId: string,
      limit: number,
      after?: CollectionPosition,
    ): Promise<{
      items: OwnedCard[];
      nextPosition: CollectionPosition | null;
    }>;
    getOwned(
      tx: PoolClient,
      playerId: string,
      cardId: string,
    ): Promise<OwnedCard | null>;
  };
  cursors: CollectionCursorProtection;
  clock?: () => Date;
}

/**
 * Read-only collection of the caller. One read transaction per request: the
 * session check, the anchor lookup and the page share its snapshot. The
 * snapshot covers one request, not a whole paginated navigation. The catalog
 * includes published cards the player has not obtained; what is personal
 * (acquisition, stage, unlocked images) is computed for this account only.
 */
export class CollectionQueryService {
  constructor(private readonly d: CollectionQueryDependencies) {}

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
  ): Promise<ListCardsResult> {
    const parsed = parseCollectionQuery(query);
    if (!parsed.ok) return { kind: 'rejected', code: parsed.reason };
    const { limit, cursor } = parsed.value;
    const binding = { accountId: player.accountId };
    let after: CollectionPosition | undefined;
    if (cursor !== undefined) {
      const decoded = this.d.cursors.decode(cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = decoded.position;
    }
    return this.d.runner.read(async (tx): Promise<ListCardsResult> => {
      if (!(await this.sessionActive(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      try {
        const page = await this.d.collection.listOwned(
          tx,
          player.accountId,
          limit,
          after,
        );
        return {
          kind: 'page',
          page: {
            items: page.items.map(projectCardView),
            nextCursor: page.nextPosition
              ? this.d.cursors.encode(page.nextPosition, binding)
              : null,
          },
        };
      } catch (error) {
        // Only an anchor that is no longer visible is the client's problem.
        if (error instanceof CollectionPositionError)
          return { kind: 'rejected', code: 'INVALID_CURSOR' };
        throw error;
      }
    });
  }

  async get(player: VerifiedPlayer, cardId: string): Promise<GetCardResult> {
    return this.d.runner.read(async (tx): Promise<GetCardResult> => {
      if (!(await this.sessionActive(tx, player)))
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const card = await this.d.collection.getOwned(
        tx,
        player.accountId,
        cardId,
      );
      return card
        ? { kind: 'card', card: projectCardView(card) }
        : { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    });
  }
}
