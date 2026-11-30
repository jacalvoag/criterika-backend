import { classifyPlayerState } from './admin-player-state.js';

const base = {
  situacionOperativa: 'HABILITADA',
  mayorDeEdad: true,
  sancionTemporal: false,
  bloqueo: false,
  privacidad: false,
};

describe('classifyPlayerState', () => {
  it.each([
    [{}, 'ACTIVA'],
    [{ privacidad: true }, 'RESTRINGIDA'],
    [{ privacidad: true, sancionTemporal: true }, 'SUSPENDIDA'],
    [{ sancionTemporal: true, bloqueo: true }, 'BLOQUEADA'],
    [
      { bloqueo: true, situacionOperativa: 'CANCELACION_EN_PROCESO' },
      'CANCELACION_EN_PROCESO',
    ],
  ])('%j da %s con la prioridad del contrato', (facts, estado) => {
    expect(classifyPlayerState({ ...base, ...facts })).toBe(estado);
  });

  it('una situación operativa desconocida es una inconsistencia del servidor', () => {
    expect(() =>
      classifyPlayerState({ ...base, situacionOperativa: 'OTRA' }),
    ).toThrow();
  });
});
