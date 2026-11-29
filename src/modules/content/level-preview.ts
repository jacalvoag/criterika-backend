import { PersistenceInvariantError } from '../../database/persistence-values.js';
import {
  FINAL_LEVEL_REWARD,
  calculateRewardPolicy,
} from '../economy/level-reward.js';
import { calculateLives, settleReservation } from '../economy/lives.js';
import type { PlayerStateRow } from '../economy/repositories/game-economy.repository.js';
import { resolveAttemptHeartbeat } from '../gameplay/attempt-heartbeat.js';
import type { AttemptRow } from '../gameplay/repositories/gameplay.rows.js';
import type { EffectiveAccountStatus } from '../accounts/player-account-access.js';
import type { LevelSummary } from './learning-path.types.js';
import type { LevelPreviewRow } from './repositories/game-content.repository.js';
import type { MinigameType } from '../minigames/minigame-type.js';

/** Project only the public contract fields, even if stored JSON has extra fields. */
export function publicCriteria(
  tipo: MinigameType,
  value: unknown,
): Record<string, string | number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new PersistenceInvariantError('Criterio de actividad inválido.');
  const data = value as Record<string, unknown>;
  if (data.tipo !== tipo)
    throw new PersistenceInvariantError('Tipo de criterio inconsistente.');
  if (tipo === 'SOPA_LETRAS') return { tipo };
  const bounds = {
    MEMORAMA: ['erroresPorPareja', 5],
    PREGUNTAS: ['porcentajeMinimo', 100],
    CRUCIGRAMA: ['comprobacionesIncorrectasPermitidas', 10],
    RELACIONAR: ['erroresPermitidos', 20],
  } as const;
  const [field, max] = bounds[tipo];
  const number = data[field];
  if (
    typeof number !== 'number' ||
    !Number.isInteger(number) ||
    number < 1 ||
    number > max
  )
    throw new PersistenceInvariantError('Valor de criterio inválido.');
  return { tipo, [field]: number };
}

export type PreviewBlock =
  | 'SIN_VIDAS'
  | 'INTENTO_ACTIVO'
  | 'SANCION'
  | 'PRERREQUISITO'
  | 'CONTENIDO_NO_DISPONIBLE'
  | 'ACEPTACION_REQUERIDA'
  | 'PRIVACIDAD'
  | 'EDAD_NO_ADMITIDA';

/** Read-only projection at server time. A timed-out reservation is consumed at its deadline. */
export function effectivePreviewLives(
  state: PlayerStateRow,
  active: AttemptRow | null,
  now: Date,
) {
  const lives = {
    totales: state.vidasTotales,
    reservadas: (active ? 1 : 0) as 0 | 1,
    proximaRegeneracionEn: state.proximaRegeneracionEn,
  };
  if (!active) return { active: false, lives: calculateLives(lives, now) };
  const heartbeat = resolveAttemptHeartbeat(active, now);
  if (heartbeat.ok) return { active: true, lives: calculateLives(lives, now) };
  if (heartbeat.resolucion !== 'ABANDONADO_POR_TIMEOUT')
    throw new PersistenceInvariantError('Intento activo inconsistente.');
  const settled = settleReservation(
    lives,
    'ABANDONADO',
    heartbeat.finalizadoEn,
  );
  if (!settled.ok)
    throw new PersistenceInvariantError('Reserva de vida inconsistente.');
  return { active: false, lives: calculateLives(settled.state, now) };
}

export function projectLevelPreview(input: {
  row: LevelPreviewRow;
  level: LevelSummary;
  state: PlayerStateRow;
  active: AttemptRow | null;
  status: EffectiveAccountStatus;
  acceptancePending: boolean;
  now: Date;
}) {
  const { row, level, state, active, status, acceptancePending, now } = input;
  if (
    !Number.isFinite(now.getTime()) ||
    row.actividades.length < 3 ||
    row.actividades.length > 6
  )
    throw new PersistenceInvariantError('Nivel publicado inválido.');
  const activities = row.actividades.map((activity, index) => {
    if (
      activity.posicion !== index + 1 ||
      !activity.instrucciones.trim() ||
      Array.from(activity.instrucciones).length > 2000
    )
      throw new PersistenceInvariantError('Actividad publicada inválida.');
    return {
      id: activity.actividadId,
      tipo: activity.tipo,
      posicion: activity.posicion,
      instrucciones: activity.instrucciones,
      criterio: publicCriteria(activity.tipo, activity.criterio),
    };
  });
  const policy = calculateRewardPolicy({
    tipo: row.tipo,
    cartaId: row.carta?.id ?? null,
    primeraAprobacionRegistrada: level.completado,
  });
  const recompensa = policy.ok
    ? policy.recompensa
    : {
        ...FINAL_LEVEL_REWARD,
        cartaId: null,
        primeraAprobacionPendiente: !level.completado,
      };
  const effective = effectivePreviewLives(state, active, now);
  const reasons: PreviewBlock[] = [];
  if (effective.lives.disponibles < 1) reasons.push('SIN_VIDAS');
  if (effective.active) reasons.push('INTENTO_ACTIVO');
  if (status.estado === 'BLOQUEADA' || status.estado === 'SUSPENDIDA')
    reasons.push('SANCION');
  if (level.motivoNoDisponible === 'PRERREQUISITO')
    reasons.push('PRERREQUISITO');
  if (level.motivoNoDisponible && level.motivoNoDisponible !== 'PRERREQUISITO')
    reasons.push('CONTENIDO_NO_DISPONIBLE');
  if (acceptancePending) reasons.push('ACEPTACION_REQUERIDA');
  if (status.restricciones.includes('PRIVACIDAD')) reasons.push('PRIVACIDAD');
  if (status.restricciones.includes('EDAD_NO_ADMITIDA'))
    reasons.push('EDAD_NO_ADMITIDA');
  return {
    nivel: level,
    unidadId: row.unidadId,
    actividades: activities,
    recompensa,
    terminosIds: row.terminosIds,
    puedeIniciar: reasons.length === 0,
    motivosBloqueo: reasons,
  };
}
