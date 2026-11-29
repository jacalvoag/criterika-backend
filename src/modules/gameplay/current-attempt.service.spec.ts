import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  CurrentAttemptService,
  type CurrentAttemptDependencies,
} from './current-attempt.service.js';

const player = { accountId: 'player', sessionId: 'session' } as VerifiedPlayer;
const now = new Date('2026-01-01T00:00:30.000Z');
const attempt = {
  id: 'attempt',
  nivelId: 'level',
  unidadId: 'unit',
  estado: 'EN_CURSO',
  iniciadoEn: new Date('2026-01-01T00:00:00.000Z'),
  ultimaComunicacionEn: new Date('2026-01-01T00:00:00.000Z'),
  gemasPrevistas: 10,
  xpPrevista: 20,
  cartaPrevistaId: null,
};
const rows = [
  {
    actividadId: 'a',
    tipo: 'SOPA_LETRAS',
    posicionInicial: 1,
    estado: 'EN_EJECUCION',
    ordenPendiente: 1,
    historial: ['EN_CURSO'],
    criterio: { tipo: 'SOPA_LETRAS', solucion: 'secreto' },
  },
  {
    actividadId: 'b',
    tipo: 'SOPA_LETRAS',
    posicionInicial: 2,
    estado: 'PENDIENTE',
    ordenPendiente: 8,
    historial: [],
    criterio: { tipo: 'SOPA_LETRAS' },
  },
  {
    actividadId: 'c',
    tipo: 'SOPA_LETRAS',
    posicionInicial: 3,
    estado: 'PENDIENTE',
    ordenPendiente: 7,
    historial: [],
    criterio: { tipo: 'SOPA_LETRAS' },
  },
];

function setup() {
  const tx = {} as PoolClient;
  const sessions = { isOwnedActive: vi.fn().mockResolvedValue(true) };
  const attempts = {
    find: vi.fn().mockResolvedValue(attempt),
    activities: vi.fn().mockResolvedValue(rows),
    executionId: vi.fn().mockResolvedValue('execution'),
  };
  const levels = { hasFirstApproval: vi.fn().mockResolvedValue(false) };
  const runner = {
    read: <T>(fn: (client: PoolClient) => Promise<T>) => fn(tx),
  };
  const dependencies = {
    runner,
    sessions,
    attempts,
    levels,
    clock: () => now,
  } as unknown as CurrentAttemptDependencies;
  return {
    service: new CurrentAttemptService(dependencies),
    sessions,
    attempts,
    levels,
    tx,
  };
}

describe('consulta del intento activo', () => {
  it('comprueba la sesión y devuelve los datos públicos en una instantánea', async () => {
    const { service, attempts, sessions, tx } = setup();
    const result = await service.get(player);
    expect(sessions.isOwnedActive).toHaveBeenCalledWith(
      tx,
      'player',
      'session',
      now,
    );
    expect(attempts.find).toHaveBeenCalledWith(tx, 'player');
    expect(result).toMatchObject({
      kind: 'current',
      intento: {
        id: 'attempt',
        pendientesIds: ['a', 'c', 'b'],
        ejecucionActualId: 'execution',
        limiteComunicacionEn: '2026-01-01T00:01:00.000Z',
        vidaReservada: true,
        recompensaPrevista: { primeraAprobacionPendiente: true },
      },
    });
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('no consulta intentos si la sesión fue revocada', async () => {
    const { service, sessions, attempts } = setup();
    sessions.isOwnedActive.mockResolvedValue(false);
    expect(await service.get(player)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(attempts.find).not.toHaveBeenCalled();
  });

  it('devuelve null cuando no existe intento activo', async () => {
    const { service, attempts } = setup();
    attempts.find.mockResolvedValue(null);
    expect(await service.get(player)).toEqual({
      kind: 'current',
      intento: null,
    });
    expect(attempts.activities).not.toHaveBeenCalled();
  });

  it('no ofrece reanudar un intento vencido al límite exacto', async () => {
    const { service, attempts } = setup();
    attempts.find.mockResolvedValue({
      ...attempt,
      ultimaComunicacionEn: new Date(now.getTime() - 60_000),
    });
    expect(await service.get(player)).toEqual({
      kind: 'current',
      intento: null,
    });
    expect(attempts.activities).not.toHaveBeenCalled();
  });

  it('rechaza un intento sin ejecución activa en lugar de inventarla', async () => {
    const { service, attempts } = setup();
    attempts.executionId.mockResolvedValue(null);
    await expect(service.get(player)).rejects.toThrow(
      'Intento en curso inconsistente',
    );
  });

  it('rechaza una cola o un historial incompatible con el estado de la actividad', async () => {
    const { service, attempts } = setup();
    attempts.activities.mockResolvedValue([
      rows[0],
      { ...rows[1], ordenPendiente: 7 },
      rows[2],
    ]);
    await expect(service.get(player)).rejects.toThrow(
      'Intento en curso inconsistente',
    );
    attempts.activities.mockResolvedValue([
      { ...rows[0], historial: ['SUPERADA'] },
      rows[1],
      rows[2],
    ]);
    await expect(service.get(player)).rejects.toThrow(
      'Intento en curso inconsistente',
    );
  });

  it('reconoce la primera aprobación existente', async () => {
    const { service, levels } = setup();
    levels.hasFirstApproval.mockResolvedValue(true);
    expect(await service.get(player)).toMatchObject({
      intento: { recompensaPrevista: { primeraAprobacionPendiente: false } },
    });
  });
});
