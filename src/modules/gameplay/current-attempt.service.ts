import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { publicCriteria } from '../content/level-preview.js';
import type { PlayerLevelPreviewReader } from '../content/player-learning-path.module.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PostgresSessionManagementRepository } from '../security/repositories/session-management.repository.js';
import {
  HEARTBEAT_TIMEOUT_MS,
  resolveAttemptHeartbeat,
} from './attempt-heartbeat.js';
import { evaluateActivityExecutions } from './activity-executions.js';
import type { PlayerActiveAttemptReader } from './player-active-attempt.module.js';

export interface CurrentAttemptDependencies {
  runner: { read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> };
  sessions: Pick<PostgresSessionManagementRepository, 'isOwnedActive'>;
  attempts: Pick<
    PlayerActiveAttemptReader,
    'find' | 'activities' | 'executionId'
  >;
  levels: Pick<PlayerLevelPreviewReader, 'hasFirstApproval'>;
  clock?: () => Date;
}

/** Read only: a timed-out attempt is not offered for resumption or changed here. */
export class CurrentAttemptService {
  constructor(private readonly d: CurrentAttemptDependencies) {}
  get(player: VerifiedPlayer) {
    return this.d.runner.read(async (tx) => {
      const now = (this.d.clock ?? (() => new Date()))();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
        throw new PersistenceInvariantError('Reloj inválido.');
      if (
        !(await this.d.sessions.isOwnedActive(
          tx,
          player.accountId,
          player.sessionId,
          now,
        ))
      )
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' } as const;
      const attempt = await this.d.attempts.find(tx, player.accountId);
      if (!attempt) return { kind: 'current', intento: null } as const;
      const heartbeat = resolveAttemptHeartbeat(attempt, now);
      if (!heartbeat.ok) return { kind: 'current', intento: null } as const;
      const rows = await this.d.attempts.activities(tx, attempt.id);
      const executionId = await this.d.attempts.executionId(tx, attempt.id);
      const approved = await this.d.levels.hasFirstApproval(
        tx,
        player.accountId,
        attempt.nivelId,
      );
      if (
        rows.length < 3 ||
        rows.length > 6 ||
        !executionId ||
        rows.filter((row) => row.estado === 'EN_EJECUCION').length !== 1 ||
        new Set(rows.map((row) => row.actividadId)).size !== rows.length ||
        rows.some((row, index) => {
          const history = evaluateActivityExecutions(row.historial);
          const pending =
            row.estado === 'PENDIENTE' ||
            row.estado === 'PENDIENTE_RECUPERACION' ||
            row.estado === 'EN_EJECUCION';
          return (
            row.posicionInicial !== index + 1 ||
            !history.ok ||
            history.estado !== row.estado ||
            pending !== (row.ordenPendiente !== null)
          );
        }) ||
        new Set(
          rows
            .filter((row) => row.ordenPendiente !== null)
            .map((row) => row.ordenPendiente),
        ).size !== rows.filter((row) => row.ordenPendiente !== null).length
      )
        throw new PersistenceInvariantError('Intento en curso inconsistente.');
      const activities = rows.map((row) => ({
        actividadId: row.actividadId,
        tipo: row.tipo,
        posicionInicial: row.posicionInicial,
        estado: row.estado,
        ejecucionesIniciadas: row.historial.length,
        criterio: publicCriteria(row.tipo, row.criterio),
      }));
      const pending = rows
        .filter(
          (row) =>
            row.estado === 'PENDIENTE' ||
            row.estado === 'PENDIENTE_RECUPERACION',
        )
        .toSorted((a, b) => a.ordenPendiente! - b.ordenPendiente!)
        .map((row) => row.actividadId);
      return {
        kind: 'current',
        intento: {
          id: attempt.id,
          nivelId: attempt.nivelId,
          unidadId: attempt.unidadId,
          estado: 'EN_CURSO',
          motivoFinalizacion: null,
          iniciadoEn: attempt.iniciadoEn.toISOString(),
          finalizadoEn: null,
          limiteComunicacionEn: new Date(
            attempt.ultimaComunicacionEn.getTime() + HEARTBEAT_TIMEOUT_MS,
          ).toISOString(),
          actividades: activities,
          pendientesIds: pending,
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
          recompensaOtorgada: null,
          vidaReservada: true,
        },
      } as const;
    });
  }
}
