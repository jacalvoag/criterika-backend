import type { PoolClient } from 'pg';
import { encodeMovementCursor } from './gem-movements.js';
import {
  EconomyProjectionError,
  PlayerEconomyService,
} from './player-economy.service.js';
import { MovementPositionNotFoundError } from './repositories/economy-read.repository.js';

const playerId = '11111111-1111-4111-8111-111111111111';
const M1 = 'cccccccc-0000-4000-8000-000000000001';
const M2 = 'cccccccc-0000-4000-8000-000000000002';
const now = new Date('2026-11-15T20:30:00Z');
const owned = {
  estadoJugador: {
    cuentaId: playerId,
    gemasSaldo: 150,
    xpTotal: 100,
    vidasTotales: 4,
    proximaRegeneracionEn: new Date('2026-11-15T20:00:00Z'),
    rachaUltimoDia: '2026-11-15',
    rachaContadorHito: 1,
    rachaZona: 'America/Mexico_City',
  },
  reservadas: 1,
  aprobaciones: [{ nivelId: 'a1' }],
  cartasObtenidas: 0,
  evolucionesObtenidas: 0,
  terminosDesbloqueados: 4,
};
const movement = (id: string) => ({
  id,
  tipo: 'RECOMPENSA_NIVEL',
  cantidad: 150,
  saldoPosterior: 150,
  creadoEn: new Date('2026-11-15T19:00:00Z'),
  referenciaId: 'dddddddd-0000-4000-8000-000000000001',
});

function setup() {
  const query = vi.fn();
  const tx = { query } as unknown as PoolClient;
  const runner = {
    read: vi.fn((work: (c: PoolClient) => unknown) => work(tx)),
  };
  const economy = {
    getOwned: vi.fn().mockResolvedValue(owned),
    movementsOwned: vi.fn().mockResolvedValue({
      items: [movement(M1)],
      nextPosition: { movementId: M1 },
    }),
  };
  const path = {
    findForPlayer: vi.fn().mockResolvedValue([
      {
        id: 'u1',
        nombre: 'U1',
        descripcion: '',
        orden: 1,
        estado: 'PUBLICADO',
        estadoCarta: 'PUBLICADO',
        niveles: [
          {
            id: 'a1',
            nombre: 'A1',
            orden: 1,
            tipo: 'NORMAL',
            estado: 'PUBLICADO',
            completado: true,
          },
          {
            id: 'a2',
            nombre: 'A2',
            orden: 2,
            tipo: 'NORMAL',
            estado: 'PUBLICADO',
            completado: false,
          },
        ],
      },
    ]),
  };
  const service = new PlayerEconomyService(
    runner as unknown as ConstructorParameters<typeof PlayerEconomyService>[0],
    economy,
    path,
    () => now,
  );
  return { tx, query, runner, economy, path, service };
}

describe('PlayerEconomyService', () => {
  it('proyecta la economía en una sola lectura y sin escribir', async () => {
    const { service, runner, query } = setup();
    expect(await service.economyOf(playerId)).toMatchObject({
      gemas: 150,
      vidas: { totales: 5, disponibles: 4, reservadas: 1 },
      calculadaEn: now.toISOString(),
    });
    expect(runner.read).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  it('el progreso usa el mismo snapshot para economía y camino', async () => {
    const { service, runner, tx, economy, path } = setup();
    expect(await service.progressOf(playerId)).toEqual({
      unidadesCompletadas: 0,
      nivelesCompletados: 1,
      siguienteNivelId: 'a2',
      cartasObtenidas: 0,
      evolucionesObtenidas: 0,
      terminosDesbloqueados: 4,
    });
    expect(runner.read).toHaveBeenCalledTimes(1);
    expect(economy.getOwned).toHaveBeenCalledWith(tx, playerId);
    expect(path.findForPlayer).toHaveBeenCalledWith(tx, playerId);
  });

  it('devuelve null sin estado de jugador', async () => {
    const { service, economy } = setup();
    economy.getOwned.mockResolvedValue(null);
    expect(await service.economyOf(playerId)).toBeNull();
    expect(await service.progressOf(playerId)).toBeNull();
  });

  it('pagina con cursor opaco y límite', async () => {
    const { service, economy, tx } = setup();
    const result = await service.movementsOf(playerId, {
      cursor: encodeMovementCursor({ movementId: M2 }),
      limit: '1',
    });
    expect(economy.movementsOwned).toHaveBeenCalledWith(tx, playerId, 1, {
      movementId: M2,
    });
    expect(result).toEqual({
      ok: true,
      page: {
        items: [
          expect.objectContaining({
            id: M1,
            descripcion: 'Recompensa por aprobar un nivel',
          }),
        ],
        nextCursor: encodeMovementCursor({ movementId: M1 }),
      },
    });
  });

  it('última página sin siguiente cursor', async () => {
    const { service, economy } = setup();
    economy.movementsOwned.mockResolvedValue({ items: [], nextPosition: null });
    expect(await service.movementsOf(playerId, {})).toEqual({
      ok: true,
      page: { items: [], nextCursor: null },
    });
    expect(economy.movementsOwned.mock.calls[0][2]).toBe(20);
  });

  it('rechaza cursor o límite inválidos sin consultar', async () => {
    const { service, runner } = setup();
    expect(await service.movementsOf(playerId, { cursor: 'x+' })).toEqual({
      ok: false,
      reason: 'INVALID_CURSOR',
    });
    expect(await service.movementsOf(playerId, { limit: '101' })).toEqual({
      ok: false,
      reason: 'INVALID_LIMIT',
    });
    expect(runner.read).not.toHaveBeenCalled();
  });

  it('un cursor de otro jugador o inexistente es INVALID_CURSOR', async () => {
    const { service, economy } = setup();
    economy.movementsOwned.mockRejectedValue(
      new MovementPositionNotFoundError(),
    );
    expect(
      await service.movementsOf(playerId, {
        cursor: encodeMovementCursor({ movementId: M2 }),
      }),
    ).toEqual({ ok: false, reason: 'INVALID_CURSOR' });
  });

  it('un error genérico con el mismo mensaje no se confunde con un cursor inválido', async () => {
    const { service, economy } = setup();
    economy.movementsOwned.mockRejectedValue(
      new Error('Posición de movimientos inválida.'),
    );
    await expect(
      service.movementsOf(playerId, {
        cursor: encodeMovementCursor({ movementId: M2 }),
      }),
    ).rejects.toThrow('Posición de movimientos inválida.');
  });

  it('otros fallos de lectura se propagan', async () => {
    const { service, economy } = setup();
    economy.movementsOwned.mockRejectedValue(new Error('conexión'));
    await expect(service.movementsOf(playerId, {})).rejects.toThrow('conexión');
  });

  it('un tipo de movimiento desconocido es una inconsistencia', async () => {
    const { service, economy } = setup();
    economy.movementsOwned.mockResolvedValue({
      items: [{ ...movement(M1), tipo: 'OTRO' }],
      nextPosition: null,
    });
    await expect(service.movementsOf(playerId, {})).rejects.toBeInstanceOf(
      EconomyProjectionError,
    );
  });
});
