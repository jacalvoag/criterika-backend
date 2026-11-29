import {
  UNCOVERED_CATEGORIES,
  CORE_UNCOVERED_CATEGORIES,
  evaluateDepuracion,
} from './depuracion-status.js';
import type { PurgeCycleResult } from './temporary-data-purge.service.js';

const clean: PurgeCycleResult = {
  registrations: 3,
  challenges: 2,
  sessions: 4,
  responses: 0,
  marks: 0,
  sessionsBlocked: 0,
  skipped: 0,
  partial: false,
  failures: [],
};

describe('evaluateDepuracion', () => {
  it('nunca es OK mientras queden categorías sin cubrir', () => {
    expect(UNCOVERED_CATEGORIES).toEqual([]);
    expect(evaluateDepuracion(clean, CORE_UNCOVERED_CATEGORIES)).toEqual({
      estado: 'PENDIENTE',
      pendientes: 0,
      codigoError: null,
    });
  });

  it('es OK solo con alcance completo y un ciclo íntegro', () => {
    expect(evaluateDepuracion(clean, [])).toEqual({
      estado: 'OK',
      pendientes: 0,
      codigoError: null,
    });
  });

  it.each([
    ['ciclo parcial', { partial: true }],
    ['sesiones bloqueadas', { sessionsBlocked: 2 }],
    ['registros omitidos por bloqueo', { skipped: 1 }],
  ])('%s impide OK aunque el alcance esté completo', (_name, patch) => {
    expect(evaluateDepuracion({ ...clean, ...patch }, []).estado).toBe(
      'PENDIENTE',
    );
  });

  it('cuenta como pendientes las sesiones bloqueadas y los registros omitidos', () => {
    expect(
      evaluateDepuracion({ ...clean, sessionsBlocked: 2, skipped: 3 }, [])
        .pendientes,
    ).toBe(5);
  });

  it('un fallo es ERROR con el primer código y prevalece sobre todo', () => {
    expect(
      evaluateDepuracion(
        {
          ...clean,
          partial: true,
          failures: ['PURGE_SESSIONS_FAILED', 'PURGE_STATUS_FAILED'],
        },
        [],
      ),
    ).toEqual({
      estado: 'ERROR',
      pendientes: 0,
      codigoError: 'PURGE_SESSIONS_FAILED',
    });
  });
});
