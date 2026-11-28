import type { PoolClient } from 'pg';
import type { PathUnitInput } from '../content/learning-path.types.js';
import type { PlayerStateRow } from './repositories/game-economy.repository.js';
import { projectEconomy, type EconomyView } from './economy-projection.js';
import {
  decodeMovementCursor,
  describeGemMovement,
  encodeMovementCursor,
  parsePageLimit,
  type GemMovementView,
  type StoredGemMovement,
} from './gem-movements.js';
import {
  summarizeProgress,
  type ProgressSummaryView,
} from './player-progress.js';

/** Message thrown by movementsOwned for an unknown or foreign anchor. */
const INVALID_POSITION_MESSAGE = 'Posición de movimientos inválida.';

interface ReadRunner {
  read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
}
interface EconomyReader {
  getOwned(
    tx: PoolClient,
    playerId: string,
  ): Promise<{
    estadoJugador: PlayerStateRow;
    reservadas: number;
    aprobaciones: { nivelId: string }[];
    cartasObtenidas: number;
    evolucionesObtenidas: number;
    terminosDesbloqueados: number;
  } | null>;
  movementsOwned(
    tx: PoolClient,
    playerId: string,
    limit?: number,
    after?: { movementId: string },
  ): Promise<{
    items: StoredGemMovement[];
    nextPosition: { movementId: string } | null;
  }>;
}
interface LearningPathReader {
  findForPlayer(tx: PoolClient, playerId: string): Promise<PathUnitInput[]>;
}

export interface GemMovementsView {
  items: GemMovementView[];
  nextCursor: string | null;
}

/** Inconsistent stored data is a server error, never a player error. */
export class EconomyProjectionError extends Error {
  constructor(reason: string) {
    super(`Proyección de economía inconsistente: ${reason}.`);
    this.name = 'EconomyProjectionError';
  }
}

export type MovementsResult =
  | { ok: true; page: GemMovementsView }
  | { ok: false; reason: 'INVALID_CURSOR' | 'INVALID_LIMIT' };

/**
 * Player views of economy and progress. Every view uses one
 * TransactionRunner.read snapshot and the server clock; nothing is written.
 * A missing player state is reported as null; behind an active session it is an
 * inconsistency that the controller answers as 500 INTERNAL_ERROR.
 */
export class PlayerEconomyService {
  constructor(
    private readonly runner: ReadRunner,
    private readonly economy: EconomyReader,
    private readonly path: LearningPathReader,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  economyOf(playerId: string): Promise<EconomyView | null> {
    return this.runner.read(async (tx) => {
      const owned = await this.economy.getOwned(tx, playerId);
      if (!owned) return null;
      const result = projectEconomy({
        state: owned.estadoJugador,
        reserved: owned.reservadas === 1 ? 1 : 0,
        at: this.now(),
      });
      if (!result.ok) throw new EconomyProjectionError(result.reason);
      return result.economy;
    });
  }

  progressOf(playerId: string): Promise<ProgressSummaryView | null> {
    return this.runner.read(async (tx) => {
      const owned = await this.economy.getOwned(tx, playerId);
      if (!owned) return null;
      const result = summarizeProgress({
        path: await this.path.findForPlayer(tx, playerId),
        aprobaciones: owned.aprobaciones,
        cartasObtenidas: owned.cartasObtenidas,
        evolucionesObtenidas: owned.evolucionesObtenidas,
        terminosDesbloqueados: owned.terminosDesbloqueados,
      });
      if (!result.ok) throw new EconomyProjectionError(result.reason);
      return result.progress;
    });
  }

  async movementsOf(
    playerId: string,
    query: { cursor?: unknown; limit?: unknown },
  ): Promise<MovementsResult> {
    const limit = parsePageLimit(query.limit);
    if (!limit.ok) return limit;
    const cursor = decodeMovementCursor(query.cursor);
    if (!cursor.ok) return cursor;
    return this.runner.read(async (tx) => {
      let page: Awaited<ReturnType<EconomyReader['movementsOwned']>>;
      try {
        page = await this.economy.movementsOwned(
          tx,
          playerId,
          limit.limit,
          cursor.position,
        );
      } catch (error) {
        if (
          cursor.position &&
          error instanceof Error &&
          error.message === INVALID_POSITION_MESSAGE
        )
          return { ok: false, reason: 'INVALID_CURSOR' } as const;
        throw error;
      }
      const items: GemMovementView[] = [];
      for (const row of page.items) {
        const described = describeGemMovement(row);
        if (!described.ok) throw new EconomyProjectionError(described.reason);
        items.push(described.movement);
      }
      return {
        ok: true,
        page: {
          items,
          nextCursor: page.nextPosition
            ? encodeMovementCursor(page.nextPosition)
            : null,
        },
      } as const;
    });
  }

  private now(): Date {
    const value = this.clock();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
      throw new EconomyProjectionError('INVALID_CLOCK');
    return new Date(value.getTime());
  }
}
