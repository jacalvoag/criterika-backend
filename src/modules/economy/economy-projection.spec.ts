import type { PlayerStateRow } from './repositories/game-economy.repository.js';
import { receiptEconomy } from './repositories/purchase-state.js';
import { projectEconomy, projectReceiptEconomy } from './economy-projection.js';

const T = new Date('2026-11-15T20:00:00Z');
const HOUR = 60 * 60 * 1000;
const at = (offsetMs: number) => new Date(T.getTime() + offsetMs);
const state = (overrides: Partial<PlayerStateRow> = {}): PlayerStateRow => ({
  cuentaId: '11111111-1111-4111-8111-111111111111',
  gemasSaldo: 150,
  xpTotal: 100,
  vidasTotales: 3,
  proximaRegeneracionEn: T,
  rachaUltimoDia: '2026-11-15',
  rachaContadorHito: 2,
  rachaZona: 'America/Mexico_City',
  ...overrides,
});
const lives = (s: PlayerStateRow, reserved: 0 | 1, now: Date) => {
  const result = projectEconomy({ state: s, reserved, at: now });
  if (!result.ok) throw new Error(result.reason);
  return result.economy.vidas;
};

describe('projectEconomy', () => {
  it('no regenera un milisegundo antes de la próxima regeneración', () => {
    expect(lives(state(), 0, at(-1))).toEqual({
      totales: 3,
      disponibles: 3,
      reservadas: 0,
      maximo: 5,
      proximaRegeneracionEn: T.toISOString(),
    });
  });

  it('regenera exactamente en el instante y programa la siguiente en 60 minutos', () => {
    expect(lives(state(), 0, at(0))).toMatchObject({
      totales: 4,
      proximaRegeneracionEn: at(HOUR).toISOString(),
    });
    expect(lives(state(), 0, at(HOUR - 1))).toMatchObject({ totales: 4 });
  });

  it('se detiene en cinco y descarta el tiempo sobrante', () => {
    expect(lives(state(), 0, at(HOUR))).toMatchObject({
      totales: 5,
      disponibles: 5,
      proximaRegeneracionEn: null,
    });
    expect(lives(state(), 0, at(10 * HOUR))).toMatchObject({
      totales: 5,
      proximaRegeneracionEn: null,
    });
  });

  it('la vida reservada cuenta dentro del tope de cinco', () => {
    expect(lives(state({ vidasTotales: 4 }), 1, at(0))).toEqual({
      totales: 5,
      disponibles: 4,
      reservadas: 1,
      maximo: 5,
      proximaRegeneracionEn: null,
    });
  });

  it('reservar no reduce totales ni activa la regeneración', () => {
    expect(
      lives(state({ vidasTotales: 5, proximaRegeneracionEn: null }), 1, at(0)),
    ).toEqual({
      totales: 5,
      disponibles: 4,
      reservadas: 1,
      maximo: 5,
      proximaRegeneracionEn: null,
    });
  });

  it('entrega gemas, XP, racha vigente y el instante de cálculo del servidor', () => {
    expect(projectEconomy({ state: state(), reserved: 0, at: at(0) })).toEqual({
      ok: true,
      economy: expect.objectContaining({
        gemas: 150,
        xp: 100,
        racha: {
          dias: 2,
          ultimaFechaLocalAprobada: '2026-11-15',
          zonaHoraria: 'America/Mexico_City',
        },
        calculadaEn: '2026-11-15T20:00:00.000Z',
      }),
    });
  });

  it('muestra cero días con la racha vencida sin mover la última fecha', () => {
    const result = projectEconomy({
      state: state(),
      reserved: 0,
      at: new Date('2026-11-17T06:00:00Z'),
    });
    expect(result.ok && result.economy.racha).toEqual({
      dias: 0,
      ultimaFechaLocalAprobada: '2026-11-15',
      zonaHoraria: 'America/Mexico_City',
    });
  });

  it('no modifica el estado recibido', () => {
    const stored = state();
    const copy = structuredClone(stored);
    projectEconomy({ state: stored, reserved: 1, at: at(5 * HOUR) });
    expect(stored).toEqual(copy);
  });

  it('rechaza una zona de racha guardada inválida', () => {
    expect(
      projectEconomy({
        state: state({ rachaZona: 'Zona/Inexistente' }),
        reserved: 0,
        at: at(0),
      }),
    ).toEqual({ ok: false, reason: 'INVALID_TIME_ZONE' });
  });
});

describe('projectReceiptEconomy', () => {
  it('pasa la validación de purchase-state con el estado confirmado', () => {
    const facts = { state: state(), reserved: 1 as const, at: at(30 * 60_000) };
    expect(receiptEconomy(projectReceiptEconomy, facts)).toEqual({
      gemas: 150,
      xp: 100,
      vidas: {
        totales: 4,
        disponibles: 3,
        reservadas: 1,
        maximo: 5,
        proximaRegeneracionEn: at(HOUR).toISOString(),
      },
      racha: {
        dias: 2,
        ultimaFechaLocalAprobada: '2026-11-15',
        zonaHoraria: 'America/Mexico_City',
      },
      calculadaEn: facts.at.toISOString(),
    });
  });

  it('lanza con una zona inválida para revertir la compra', () => {
    expect(() =>
      projectReceiptEconomy({
        state: state({ rachaZona: '+02:00' }),
        reserved: 0,
        at: at(0),
      }),
    ).toThrow();
  });
});
