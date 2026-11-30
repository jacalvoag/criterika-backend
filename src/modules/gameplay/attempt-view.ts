import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { publicCriteria } from '../content/level-preview.js';
import { HEARTBEAT_TIMEOUT_MS } from './attempt-heartbeat.js';
import { evaluateActivityExecutions } from './activity-executions.js';
import type {
  AttemptRow,
  AttemptActivityRow,
} from './repositories/gameplay.rows.js';
import type { GameplayRepository } from './repositories/gameplay.repository.js';

export function projectAttempt(
  attempt: AttemptRow,
  rows: AttemptActivityRow[],
  executionId: string | null,
  approved: boolean,
  reward: {
    gemas: number;
    xp: number;
    cartaId: string | null;
    terminosIds: string[];
  } | null,
) {
  const active = attempt.estado === 'EN_CURSO';
  const queued = rows.flatMap((row) =>
    row.ordenPendiente === null ? [] : [{ row, order: row.ordenPendiente }],
  );
  if (
    rows.length < 3 ||
    rows.length > 6 ||
    active !== Boolean(executionId) ||
    rows.filter((row) => row.estado === 'EN_EJECUCION').length !==
      Number(active) ||
    new Set(rows.map((row) => row.actividadId)).size !== rows.length ||
    new Set(queued.map((item) => item.order)).size !== queued.length ||
    rows.some((row, index) => {
      const history = evaluateActivityExecutions(row.historial);
      const inQueue = [
        'PENDIENTE',
        'PENDIENTE_RECUPERACION',
        'EN_EJECUCION',
      ].includes(row.estado);
      return (
        row.posicionInicial !== index + 1 ||
        !history.ok ||
        history.estado !== row.estado ||
        inQueue !== (row.ordenPendiente !== null)
      );
    })
  )
    throw new PersistenceInvariantError('Intento en curso inconsistente.');
  return {
    id: attempt.id,
    nivelId: attempt.nivelId,
    unidadId: attempt.unidadId,
    estado: attempt.estado,
    motivoFinalizacion: attempt.motivoFinalizacion ?? null,
    iniciadoEn: attempt.iniciadoEn.toISOString(),
    finalizadoEn: attempt.finalizadoEn?.toISOString() ?? null,
    limiteComunicacionEn: new Date(
      attempt.ultimaComunicacionEn.getTime() + HEARTBEAT_TIMEOUT_MS,
    ).toISOString(),
    actividades: rows.map((row) => ({
      actividadId: row.actividadId,
      tipo: row.tipo,
      posicionInicial: row.posicionInicial,
      estado: row.estado,
      ejecucionesIniciadas: row.historial.length,
      criterio: publicCriteria(row.tipo, row.criterio),
    })),
    pendientesIds: queued
      .sort((a, b) => a.order - b.order)
      .map(({ row }) => row.actividadId),
    actividadesSuperadas: rows.filter((row) => row.estado === 'SUPERADA')
      .length,
    totalActividades: rows.length,
    ejecucionActualId: executionId,
    recompensaPrevista: {
      gemas: attempt.gemasPrevistas,
      xp: attempt.xpPrevista,
      cartaId: attempt.cartaPrevistaId,
      primeraAprobacionPendiente: !approved,
    },
    recompensaOtorgada: reward,
    vidaReservada: active,
  };
}

export async function readAttemptView(
  tx: PoolClient,
  repo: GameplayRepository,
  attempt: AttemptRow,
) {
  const facts = await repo.findAttemptReward(tx, attempt);
  const rows = await repo.findAttemptActivities(tx, attempt.id);
  const executionId =
    attempt.estado === 'EN_CURSO'
      ? await repo.findCurrentExecutionId(tx, attempt.id)
      : null;
  return projectAttempt(
    attempt,
    rows,
    executionId,
    facts.approved,
    facts.reward,
  );
}
