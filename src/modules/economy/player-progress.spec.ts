import type {
  PathLevelInput,
  PathUnitInput,
} from '../content/learning-path.types.js';
import { summarizeProgress } from './player-progress.js';

const level = (
  id: string,
  orden: number,
  overrides: Partial<PathLevelInput> = {},
): PathLevelInput => ({
  id,
  nombre: `Nivel ${id}`,
  orden,
  tipo: 'NORMAL',
  estado: 'PUBLICADO',
  completado: false,
  ...overrides,
});
const unit = (
  id: string,
  orden: number,
  niveles: PathLevelInput[],
  overrides: Partial<PathUnitInput> = {},
): PathUnitInput => ({
  id,
  nombre: `Unidad ${id}`,
  descripcion: 'Descripción',
  orden,
  estado: 'PUBLICADO',
  estadoCarta: 'PUBLICADO',
  niveles,
  ...overrides,
});
const counts = {
  cartasObtenidas: 1,
  evolucionesObtenidas: 2,
  terminosDesbloqueados: 3,
};

describe('summarizeProgress', () => {
  it('cuenta unidades completadas y elige el primer nivel disponible pendiente', () => {
    const result = summarizeProgress({
      path: [
        unit('u2', 2, [level('b1', 1), level('b2', 2)]),
        unit('u1', 1, [
          level('a1', 1, { completado: true }),
          level('a2', 2, { completado: true, tipo: 'FINAL_UNIDAD' }),
        ]),
      ],
      aprobaciones: [{ nivelId: 'a1' }, { nivelId: 'a2' }],
      ...counts,
    });
    expect(result).toEqual({
      ok: true,
      progress: {
        unidadesCompletadas: 1,
        nivelesCompletados: 2,
        siguienteNivelId: 'b1',
        ...counts,
      },
    });
  });

  it('no salta un nivel deshabilitado pendiente: no hay siguiente elegible', () => {
    const result = summarizeProgress({
      path: [
        unit('u1', 1, [
          level('a1', 1, { completado: true }),
          level('a2', 2, { estado: 'DESHABILITADO' }),
          level('a3', 3),
        ]),
      ],
      aprobaciones: [{ nivelId: 'a1' }],
      ...counts,
    });
    expect(result.ok && result.progress.siguienteNivelId).toBeNull();
  });

  it('un final de unidad sin carta publicada no es elegible', () => {
    const result = summarizeProgress({
      path: [
        unit(
          'u1',
          1,
          [
            level('a1', 1, { completado: true }),
            level('a2', 2, { tipo: 'FINAL_UNIDAD' }),
          ],
          { estadoCarta: 'BORRADOR' },
        ),
      ],
      aprobaciones: [{ nivelId: 'a1' }],
      ...counts,
    });
    expect(result.ok && result.progress.siguienteNivelId).toBeNull();
  });

  it('con todo completado no hay siguiente nivel', () => {
    const result = summarizeProgress({
      path: [unit('u1', 1, [level('a1', 1, { completado: true })])],
      aprobaciones: [{ nivelId: 'a1' }],
      ...counts,
    });
    expect(result).toMatchObject({
      ok: true,
      progress: { unidadesCompletadas: 1, siguienteNivelId: null },
    });
  });

  it('cuenta cada nivel aprobado una sola vez', () => {
    const result = summarizeProgress({
      path: [],
      aprobaciones: [{ nivelId: 'a1' }, { nivelId: 'a1' }],
      ...counts,
    });
    expect(result.ok && result.progress.nivelesCompletados).toBe(1);
  });

  it('reporta un camino inconsistente', () => {
    expect(
      summarizeProgress({
        path: [
          unit('u1', 1, [level('a1', 1)]),
          unit('u2', 1, [level('b1', 1)]),
        ],
        aprobaciones: [],
        ...counts,
      }),
    ).toEqual({ ok: false, reason: 'INCONSISTENT_PATH' });
  });
});
