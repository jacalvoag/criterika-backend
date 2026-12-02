import { AcceptancePositionError } from '../legal/repositories/legal-acceptance.repository.js';
import type {
  PostgresAdminLegalAcceptanceRepository,
  AdminLegalAcceptance,
} from './repositories/admin-legal-acceptance.repository.js';
import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { hasRecentIdentity } from '../auth/session-reauthentication.js';
import type { PlayerLearningPathReader } from '../content/player-learning-path.module.js';
import {
  projectEconomy,
  type EconomyView,
} from '../economy/economy-projection.js';
import {
  describeGemMovement,
  type GemMovementView,
} from '../economy/gem-movements.js';
import { adjustLives } from '../economy/life-adjustment.js';
import {
  summarizeProgress,
  type ProgressSummaryView,
} from '../economy/player-progress.js';
import type { PostgresEconomyReadRepository } from '../economy/repositories/economy-read.repository.js';
import { MovementPositionNotFoundError } from '../economy/repositories/economy-read.repository.js';
import type { GameEconomyRepository } from '../economy/repositories/game-economy.repository.js';
import type { AdminPageCursor } from '../security/admin-page-cursor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { AdminSnapshotReader } from '../security/admin-snapshot-reader.js';
import type {
  AdminWriteExecutor,
  AdminWriteRejectionCode,
  ProblemDetailError,
} from '../security/admin-write-executor.js';
import {
  runAdminWrite,
  type AdminSaved,
  type WriteOutcome,
} from '../security/admin-write-service.js';
import type {
  AdjustmentFields,
  AdminPlayerPageQuery,
  AdminPlayerQuery,
  ProgressCorrectionFields,
  SensitiveAccessFields,
  LegalAcceptanceAccessFields,
} from './admin-player-request.js';
import { projectUserProfile } from './player-profile-view.js';
import type { PostgresAdminPlayerRepository } from './repositories/admin-player.repository.js';
import type { PostgresAdminPlayerWriteRepository } from './repositories/admin-player-write.repository.js';
import type { PostgresPlayerAccountStateRepository } from './repositories/player-account-state.repository.js';
import type { PostgresPlayerProfileRepository } from './repositories/player-profile.repository.js';

/** The other capabilities this service reuses to restore progress exactly like a normal approval. */
export interface ProgressRestorer {
  insertFirstApproval(
    tx: PoolClient,
    input: {
      jugadorId: string;
      nivelId: string;
      intentoOrigenId: string;
      aprobadaEn: Date;
      gemasOtorgadas: number;
      xpOtorgada: number;
    },
  ): Promise<{ aprobacionId: string } | null>;
  creditLevelReward: GameEconomyRepository['creditLevelReward'];
  grantCard(
    tx: PoolClient,
    input: {
      jugadorId: string;
      cartaId: string;
      aprobacionOrigenId: string;
      obtenidaEn: Date;
    },
  ): Promise<void>;
  grantAttemptTerms(
    tx: PoolClient,
    input: {
      jugadorId: string;
      intentoId: string;
      aprobacionOrigenId: string;
      desbloqueadosEn: Date;
    },
  ): Promise<string[]>;
}

export interface AdminPlayerDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  players: Pick<PostgresAdminPlayerRepository, 'list' | 'summary'>;
  writes: PostgresAdminPlayerWriteRepository;
  economy: Pick<PostgresEconomyReadRepository, 'getOwned' | 'movementsOwned'>;
  path: Pick<PlayerLearningPathReader, 'findForPlayer'>;
  profiles: Pick<PostgresPlayerProfileRepository, 'getOwned'>;
  states: Pick<PostgresPlayerAccountStateRepository, 'getOwned'>;
  restorer: ProgressRestorer;
  cursors: AdminPageCursor;
  movementCursors: AdminPageCursor;
  acceptances: PostgresAdminLegalAcceptanceRepository;
  acceptanceCursors: AdminPageCursor;
  clock?: () => Date;
}

export interface PlayerSummaryView {
  id: string;
  nombreVisible: string;
  estado: string;
  creadaEn: string;
}
export interface AdminPlayerView {
  jugador: PlayerSummaryView;
  economia: EconomyView;
  progreso: ProgressSummaryView;
}
export interface AdjustmentView {
  id: string;
  jugadorId: string;
  campo: 'GEMAS' | 'XP' | 'VIDAS';
  cantidad: number;
  creadoEn: string;
  economia: EconomyView;
}
export interface ProgressCorrectionView {
  id: string;
  jugadorId: string;
  progreso: ProgressSummaryView;
  economia: EconomyView;
  creadaEn: string;
}

export type PlayerReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND' | 'INVALID_CURSOR';
    };

export type PlayerWriteResult<T> =
  | { kind: 'saved'; status: number; body: T | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

export const playerRoute = (playerId: string) =>
  `/api/v1/admin/players/${playerId}`;

interface Base {
  playerId: string;
  key: string;
  requestId: string;
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * Administrative players. Reads use one snapshot. Every write takes the
 * player's economic state FOR UPDATE first (the same lock the game writers
 * take), checks the recent confirmation of identity again with the
 * transaction instant and writes the correction, the ledger and the audit
 * trail in the same transaction as the idempotency key. The actor is always
 * the verified administrator; nothing in a body can name another one.
 */
export class AdminPlayerService {
  constructor(private readonly d: AdminPlayerDependencies) {}

  private now() {
    return (this.d.clock ?? (() => new Date()))();
  }

  async list(
    admin: VerifiedAdmin,
    requestId: string,
    query: AdminPlayerQuery,
  ): Promise<
    PlayerReadResult<{ items: PlayerSummaryView[]; nextCursor: string | null }>
  > {
    const binding = [
      admin.accountId.toLowerCase(),
      query.q ?? '',
      query.estado ?? '',
    ];
    let after: { playerId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.cursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { playerId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, (tx, at) =>
        this.d.players.list(
          tx,
          at,
          {
            ...(query.q === undefined ? {} : { q: query.q }),
            ...(query.estado === undefined ? {} : { estado: query.estado }),
          },
          query.limit,
          after,
        ),
      );
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const page = read.value;
      return {
        kind: 'ok',
        value: {
          items: page.items.map((p) => ({
            id: p.id,
            nombreVisible: p.nombreVisible,
            estado: p.estado,
            creadaEn: p.creadaEn.toISOString(),
          })),
          nextCursor: page.nextPosition
            ? this.d.cursors.encode(page.nextPosition.playerId, binding)
            : null,
        },
      };
    } catch (error) {
      if (
        after &&
        error instanceof PersistenceInvariantError &&
        error.message === 'Posición de jugadores inválida.'
      )
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  async get(
    admin: VerifiedAdmin,
    requestId: string,
    playerId: string,
  ): Promise<PlayerReadResult<AdminPlayerView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx, at) => {
      const summary = await this.d.players.summary(tx, playerId, at);
      if (!summary) return null;
      const owned = await this.d.economy.getOwned(tx, playerId);
      if (!owned) return null;
      return {
        jugador: {
          id: summary.id,
          nombreVisible: summary.nombreVisible,
          estado: summary.estado,
          creadaEn: summary.creadaEn.toISOString(),
        },
        economia: this.economyOf(owned.estadoJugador, owned.reservadas, at),
        progreso: await this.progressOf(tx, playerId, owned),
      };
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  async movements(
    admin: VerifiedAdmin,
    requestId: string,
    playerId: string,
    query: AdminPlayerPageQuery,
  ): Promise<
    PlayerReadResult<{ items: GemMovementView[]; nextCursor: string | null }>
  > {
    const binding = [admin.accountId.toLowerCase(), playerId];
    let after: { movementId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.movementCursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { movementId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, async (tx) => {
        if (!(await this.d.economy.getOwned(tx, playerId))) return null;
        return this.d.economy.movementsOwned(tx, playerId, query.limit, after);
      });
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
      const items = read.value.items.map((row) => {
        const described = describeGemMovement(row);
        if (!described.ok)
          throw new PersistenceInvariantError('Movimiento de gemas inválido.');
        return described.movement;
      });
      return {
        kind: 'ok',
        value: {
          items,
          nextCursor: read.value.nextPosition
            ? this.d.movementCursors.encode(
                read.value.nextPosition.movementId,
                binding,
              )
            : null,
        },
      };
    } catch (error) {
      if (after && error instanceof MovementPositionNotFoundError)
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  private economyOf(
    state: Parameters<typeof projectEconomy>[0]['state'],
    reservadas: number,
    at: Date,
  ): EconomyView {
    const result = projectEconomy({
      state,
      reserved: reservadas === 1 ? 1 : 0,
      at,
    });
    if (!result.ok)
      throw new PersistenceInvariantError('Zona de racha almacenada inválida.');
    return result.economy;
  }

  private async progressOf(
    tx: PoolClient,
    playerId: string,
    owned: {
      aprobaciones: { nivelId: string }[];
      cartasObtenidas: number;
      evolucionesObtenidas: number;
      terminosDesbloqueados: number;
    },
  ): Promise<ProgressSummaryView> {
    const result = summarizeProgress({
      path: await this.d.path.findForPlayer(tx, playerId),
      aprobaciones: owned.aprobaciones,
      cartasObtenidas: owned.cartasObtenidas,
      evolucionesObtenidas: owned.evolucionesObtenidas,
      terminosDesbloqueados: owned.terminosDesbloqueados,
    });
    if (!result.ok)
      throw new PersistenceInvariantError(
        'Camino de aprendizaje inconsistente.',
      );
    return result.progress;
  }

  private write<T>(
    admin: VerifiedAdmin,
    spec: Base & {
      segment: string;
      status: 200 | 201;
      motivo: string;
      fingerprint: unknown;
      run: (
        tx: PoolClient,
        at: Date,
        recheck: () => Promise<Date | null>,
      ) => Promise<WriteOutcome<T>>;
    },
  ): Promise<AdminSaved<T>> {
    return runAdminWrite<T, T>(this.d.executor, admin, {
      method: 'POST',
      route: `${playerRoute(spec.playerId)}/${spec.segment}`,
      key: spec.key,
      requestId: spec.requestId,
      motivo: spec.motivo,
      fingerprint: spec.fingerprint,
      status: spec.status,
      // Also enforced by the executor after the claim (replays included) and
      // before confirming, so no wait in between can outlive the window.
      recentIdentity: async (tx, clock) => {
        const confirmed = await this.d.writes.identityConfirmedAt(
          tx,
          admin.sessionId,
        );
        return hasRecentIdentity(confirmed, clock());
      },
      run: async (tx) => {
        // Fresh instant: null when the confirmation of identity is no longer recent.
        const recheck = async (): Promise<Date | null> => {
          const at = this.now();
          const confirmed = await this.d.writes.identityConfirmedAt(
            tx,
            admin.sessionId,
          );
          return hasRecentIdentity(confirmed, at) ? at : null;
        };
        const at = await recheck();
        if (!at) return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
        return spec.run(tx, at, recheck);
      },
      project: (value) => value as unknown as JsonValue,
    });
  }

  /** Consultation of personal data: the audit event is written with the read, or nothing is. */
  accessPersonalData(
    admin: VerifiedAdmin,
    input: Base & { fields: SensitiveAccessFields },
  ) {
    return this.write<Record<string, JsonValue>>(admin, {
      ...input,
      segment: 'personal-data-accesses',
      status: 200,
      motivo: input.fields.motivo,
      fingerprint: input.fields,
      run: async (tx, at) => {
        // A read of one account: no economic lock, the event and the read share the transaction.
        const profile = await this.d.profiles.getOwned(tx, input.playerId);
        if (!profile) return { kind: 'not_found' };
        const request = input.fields.solicitudPrivacidadId;
        if (
          request &&
          !(await this.d.writes.requestBelongsTo(tx, request, input.playerId))
        )
          return {
            kind: 'invalid',
            errors: [
              {
                path: '/solicitudPrivacidadId',
                code: 'REQUEST_NOT_OF_OWNER',
                message: 'La solicitud no corresponde al titular.',
              },
            ],
          };
        await this.d.writes.recordPersonalAccess(tx, input.playerId, request);
        const state = await this.d.states.getOwned(tx, input.playerId, at);
        if (!state) return { kind: 'not_found' };
        return { kind: 'saved', value: projectUserProfile(profile, state) };
      },
    });
  }

  accessLegalAcceptances(
    admin: VerifiedAdmin,
    input: Base & { fields: LegalAcceptanceAccessFields },
  ) {
    const binding = [admin.accountId.toLowerCase(), input.playerId];
    let after: { acceptanceId: string } | undefined;
    if (input.fields.cursor !== undefined) {
      const decoded = this.d.acceptanceCursors.decode(
        input.fields.cursor,
        binding,
      );
      if (!decoded.ok)
        return Promise.resolve({
          kind: 'rejected' as const,
          code: 'INVALID_CURSOR' as const,
        });
      after = { acceptanceId: decoded.anchorId };
    }
    return this.write<{
      items: AdminLegalAcceptance[];
      nextCursor: string | null;
    }>(admin, {
      ...input,
      segment: 'legal-acceptance-accesses',
      status: 200,
      motivo: input.fields.motivo,
      fingerprint: {
        motivo: input.fields.motivo,
        solicitudPrivacidadId: input.fields.solicitudPrivacidadId,
        limit: input.fields.limit,
        cursor: input.fields.cursor ?? null,
      },
      run: async (tx) => {
        if (!(await this.d.acceptances.playerExists(tx, input.playerId)))
          return { kind: 'not_found' };
        const request = input.fields.solicitudPrivacidadId;
        if (
          request &&
          !(await this.d.writes.requestBelongsTo(tx, request, input.playerId))
        )
          return {
            kind: 'invalid',
            errors: [
              {
                path: '/solicitudPrivacidadId',
                code: 'REQUEST_NOT_OF_OWNER',
                message: 'La solicitud no corresponde al titular.',
              },
            ],
          };
        try {
          const page = await this.d.acceptances.list(
            tx,
            input.playerId,
            input.fields.limit,
            after,
          );
          await this.d.writes.recordPersonalAccess(tx, input.playerId, request);
          return {
            kind: 'saved',
            value: {
              items: page.items,
              nextCursor: page.nextPosition
                ? this.d.acceptanceCursors.encode(
                    page.nextPosition.acceptanceId,
                    binding,
                  )
                : null,
            },
          };
        } catch (error) {
          if (error instanceof AcceptancePositionError)
            return { kind: 'rejected', code: 'INVALID_CURSOR' };
          throw error;
        }
      },
    });
  }

  adjustGems(admin: VerifiedAdmin, input: Base & { fields: AdjustmentFields }) {
    return this.adjust(admin, input, 'GEMAS');
  }
  adjustXp(admin: VerifiedAdmin, input: Base & { fields: AdjustmentFields }) {
    return this.adjust(admin, input, 'XP');
  }
  adjustLives(
    admin: VerifiedAdmin,
    input: Base & { fields: AdjustmentFields },
  ) {
    return this.adjust(admin, input, 'VIDAS');
  }

  private adjust(
    admin: VerifiedAdmin,
    input: Base & { fields: AdjustmentFields },
    campo: 'GEMAS' | 'XP' | 'VIDAS',
  ) {
    const segment = {
      GEMAS: 'gem-adjustments',
      XP: 'xp-adjustments',
      VIDAS: 'life-adjustments',
    }[campo];
    return this.write<AdjustmentView>(admin, {
      ...input,
      segment,
      status: 201,
      motivo: input.fields.motivo,
      fingerprint: input.fields,
      run: async (tx, _first, recheck) => {
        const { cantidad, casoRevisionId, motivo } = input.fields;
        const locked = await this.d.writes.lock(tx, input.playerId);
        if (!locked) return { kind: 'not_found' };
        // The lock can wait: the confirmation and the instant are read again after it.
        const at = await recheck();
        if (!at) return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
        if (
          casoRevisionId &&
          !(await this.d.writes.caseBelongsTo(
            tx,
            casoRevisionId,
            input.playerId,
          ))
        )
          return {
            kind: 'invalid',
            errors: [
              {
                path: '/casoRevisionId',
                code: 'CASE_NOT_FOUND',
                message: 'El caso no existe para este jugador.',
              },
            ],
          };
        const state = { ...locked.state };
        if (campo === 'GEMAS') {
          const saldo = state.gemasSaldo + cantidad;
          if (saldo < 0) return { kind: 'rejected', code: 'INSUFFICIENT_GEMS' };
          if (saldo > MAX_SAFE) return { kind: 'state_conflict' };
          const correction = await this.d.writes.recordCorrection(tx, {
            playerId: input.playerId,
            tipo: 'GEMAS',
            cantidad,
            casoRevisionId: casoRevisionId ?? null,
            motivo,
          });
          await this.d.writes.applyGems(
            tx,
            input.playerId,
            cantidad,
            saldo,
            correction.id,
          );
          state.gemasSaldo = saldo;
          return this.adjusted(input.playerId, 'GEMAS', cantidad, correction, {
            state,
            reservada: locked.reservada,
            at,
          });
        }
        if (campo === 'XP') {
          const xp = state.xpTotal + cantidad;
          if (xp < 0 || xp > MAX_SAFE) return { kind: 'state_conflict' };
          const correction = await this.d.writes.recordCorrection(tx, {
            playerId: input.playerId,
            tipo: 'XP',
            cantidad,
            casoRevisionId: casoRevisionId ?? null,
            motivo,
          });
          await this.d.writes.applyXp(tx, input.playerId, xp);
          state.xpTotal = xp;
          return this.adjusted(input.playerId, 'XP', cantidad, correction, {
            state,
            reservada: locked.reservada,
            at,
          });
        }
        const lives = adjustLives(
          {
            totales: state.vidasTotales,
            reservadas: locked.reservada,
            proximaRegeneracionEn: state.proximaRegeneracionEn,
          },
          cantidad,
          at,
        );
        if (!lives.ok) {
          if (lives.reason === 'LIFE_CAP_EXCEEDED')
            return { kind: 'rejected', code: 'LIFE_CAP_EXCEEDED' };
          if (lives.reason === 'WOULD_REMOVE_RESERVED_LIFE')
            return { kind: 'state_conflict' };
          throw new PersistenceInvariantError('Reloj de vidas inconsistente.');
        }
        const correction = await this.d.writes.recordCorrection(tx, {
          playerId: input.playerId,
          tipo: 'VIDAS',
          cantidad,
          casoRevisionId: casoRevisionId ?? null,
          motivo,
        });
        await this.d.writes.applyLives(tx, input.playerId, {
          vidasTotales: lives.state.totales,
          proximaRegeneracionEn: lives.state.proximaRegeneracionEn,
        });
        state.vidasTotales = lives.state.totales;
        state.proximaRegeneracionEn = lives.state.proximaRegeneracionEn;
        return this.adjusted(input.playerId, 'VIDAS', cantidad, correction, {
          state,
          reservada: locked.reservada,
          at,
        });
      },
    });
  }

  private adjusted(
    playerId: string,
    campo: 'GEMAS' | 'XP' | 'VIDAS',
    cantidad: number,
    correction: { id: string; creadaEn: Date },
    after: {
      state: Parameters<typeof projectEconomy>[0]['state'];
      reservada: number;
      at: Date;
    },
  ): WriteOutcome<AdjustmentView> {
    return {
      kind: 'saved',
      value: {
        id: correction.id,
        jugadorId: playerId,
        campo,
        cantidad,
        creadoEn: correction.creadaEn.toISOString(),
        economia: this.economyOf(after.state, after.reservada, after.at),
      },
    };
  }

  /**
   * Restores the rewards of an approved attempt exactly like the normal flow
   * and only what is missing: approval, level reward, card and terms are each
   * idempotent. An attempt that is not approved, or a level already approved
   * by another attempt, is a conflict; a correction with nothing missing too.
   */
  correctProgress(
    admin: VerifiedAdmin,
    input: Base & { fields: ProgressCorrectionFields },
  ) {
    return this.write<ProgressCorrectionView>(admin, {
      ...input,
      segment: 'progress-corrections',
      status: 201,
      motivo: input.fields.motivo,
      fingerprint: input.fields,
      run: async (tx, _first, recheck) => {
        const locked = await this.d.writes.lock(tx, input.playerId);
        if (!locked) return { kind: 'not_found' };
        const at = await recheck();
        if (!at) return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
        const attempt = await this.d.writes.attempt(
          tx,
          input.fields.intentoAprobadoId,
          input.playerId,
        );
        if (!attempt) return { kind: 'not_found' };
        if (attempt.estado !== 'APROBADO') return { kind: 'state_conflict' };
        let changed = false;
        let approval = await this.d.writes.approvalOf(
          tx,
          input.playerId,
          attempt.nivelId,
        );
        if (approval && approval.intentoOrigenId !== attempt.id)
          return { kind: 'state_conflict' };
        if (!approval) {
          const created = await this.d.restorer.insertFirstApproval(tx, {
            jugadorId: input.playerId,
            nivelId: attempt.nivelId,
            intentoOrigenId: attempt.id,
            aprobadaEn: at,
            gemasOtorgadas: attempt.gemasPrevistas,
            xpOtorgada: attempt.xpPrevista,
          });
          if (!created) return { kind: 'state_conflict' };
          approval = { id: created.aprobacionId, intentoOrigenId: attempt.id };
          changed = true;
        }
        if (!(await this.d.writes.hasRewardMovement(tx, approval.id))) {
          await this.d.restorer.creditLevelReward(tx, {
            cuentaId: input.playerId,
            aprobacionId: approval.id,
            gemas: attempt.gemasPrevistas,
            xp: attempt.xpPrevista,
            registradaEn: at,
          });
          changed = true;
        }
        if (
          attempt.cartaPrevistaId &&
          !(await this.d.writes.ownsCard(
            tx,
            input.playerId,
            attempt.cartaPrevistaId,
          ))
        ) {
          await this.d.restorer.grantCard(tx, {
            jugadorId: input.playerId,
            cartaId: attempt.cartaPrevistaId,
            aprobacionOrigenId: approval.id,
            obtenidaEn: at,
          });
          changed = true;
        }
        const terms = await this.d.restorer.grantAttemptTerms(tx, {
          jugadorId: input.playerId,
          intentoId: attempt.id,
          aprobacionOrigenId: approval.id,
          desbloqueadosEn: at,
        });
        if (terms.length > 0) changed = true;
        if (!changed) return { kind: 'state_conflict' };
        const correction = await this.d.writes.recordCorrection(tx, {
          playerId: input.playerId,
          tipo: 'RESTAURACION_PROGRESO',
          cantidad: null,
          intentoAprobadoId: attempt.id,
          motivo: input.fields.motivo,
        });
        const owned = await this.d.economy.getOwned(tx, input.playerId);
        if (!owned) return { kind: 'not_found' };
        return {
          kind: 'saved',
          value: {
            id: correction.id,
            jugadorId: input.playerId,
            progreso: await this.progressOf(tx, input.playerId, owned),
            economia: this.economyOf(owned.estadoJugador, owned.reservadas, at),
            creadaEn: correction.creadaEn.toISOString(),
          },
        };
      },
    });
  }
}
