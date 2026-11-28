import type { PlayerStateRow } from './repositories/game-economy.repository.js';
import type {
  PurchaseFacts,
  ReceiptEconomyProjector,
} from './repositories/purchase-state.js';
import { calculateLives, MAX_LIVES } from './lives.js';
import { currentStreak } from './streak.js';

/** Schema Economy of the OpenAPI contract. */
export interface EconomyView {
  gemas: number;
  xp: number;
  vidas: {
    totales: number;
    disponibles: number;
    reservadas: number;
    maximo: number;
    proximaRegeneracionEn: string | null;
  };
  racha: {
    dias: number;
    ultimaFechaLocalAprobada: string | null;
    zonaHoraria: string;
  };
  calculadaEn: string;
}

export interface EconomyFacts {
  state: PlayerStateRow;
  reserved: 0 | 1;
  /** Server instant; the projection never reads the clock. */
  at: Date;
}

export type EconomyProjection =
  | { ok: true; economy: EconomyView }
  | { ok: false; reason: 'INVALID_TIME_ZONE' };

/**
 * Effective economy at the server instant: lives with regeneration up to five
 * including the reserved one, and the visible streak. Pure and read only; the
 * stored state is never written back by a query.
 */
export function projectEconomy({
  state,
  reserved,
  at,
}: EconomyFacts): EconomyProjection {
  const lives = calculateLives(
    {
      totales: state.vidasTotales,
      reservadas: reserved,
      proximaRegeneracionEn: state.proximaRegeneracionEn,
    },
    at,
  );
  const streak = currentStreak(
    {
      dias: state.rachaContadorHito,
      ultimaFechaLocalAprobada: state.rachaUltimoDia,
      zonaHoraria: state.rachaZona,
    },
    at,
  );
  if (!streak.ok) return streak;
  return {
    ok: true,
    economy: {
      gemas: state.gemasSaldo,
      xp: state.xpTotal,
      vidas: {
        totales: lives.totales,
        disponibles: lives.disponibles,
        reservadas: lives.reservadas,
        maximo: MAX_LIVES,
        proximaRegeneracionEn:
          lives.proximaRegeneracionEn?.toISOString() ?? null,
      },
      racha: streak.racha,
      calculadaEn: at.toISOString(),
    },
  };
}

/**
 * Real projector for purchase receipts (purchase-state.ts validates it against
 * the confirmed state). An invalid stored zone is a server inconsistency, so it
 * throws and the purchase transaction rolls back.
 */
export const projectReceiptEconomy: ReceiptEconomyProjector = (
  facts: PurchaseFacts,
) => {
  const result = projectEconomy(facts);
  if (!result.ok) throw new Error('Zona de racha almacenada inválida.');
  return { ...result.economy };
};
