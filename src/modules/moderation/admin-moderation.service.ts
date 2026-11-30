import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { finishReservedAttempt } from '../gameplay/attempt-settlement.js';
import type { GameplayRepository } from '../gameplay/repositories/gameplay.repository.js';
import type { PlayerGameLives } from '../economy/player-game-lives.module.js';
import type { PostgresAdminPlayerWriteRepository } from '../accounts/repositories/admin-player-write.repository.js';
import type { AdminPageCursor } from '../security/admin-page-cursor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { AdminSnapshotReader } from '../security/admin-snapshot-reader.js';
import { runSensitiveAdminWrite } from '../security/admin-sensitive-write.js';
import type {
  AdminWriteExecutor,
  AdminWriteRejectionCode,
  ProblemDetailError,
} from '../security/admin-write-executor.js';
import { runAdminWrite } from '../security/admin-write-service.js';
import type {
  CaseQuery,
  CaseResolutionFields,
  ModerationPageQuery,
  ReasonFields,
  SanctionFields,
} from './admin-moderation-request.js';
import type {
  CaseRow,
  PostgresAdminModerationRepository,
  SanctionRow,
} from './repositories/admin-moderation.repository.js';

const DAY_MS = 86_400_000;

export interface AdminModerationDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  moderation: PostgresAdminModerationRepository;
  writes: Pick<
    PostgresAdminPlayerWriteRepository,
    'lock' | 'identityConfirmedAt'
  >;
  game: Pick<GameplayRepository, 'lockActiveAttempt' | 'finishAttempt'>;
  lives: Pick<PlayerGameLives, 'update'>;
  sanctionCursors: AdminPageCursor;
  caseCursors: AdminPageCursor;
  clock?: () => Date;
}

export interface SanctionView {
  id: string;
  jugadorId: string;
  tipo: 'TEMPORAL' | 'BLOQUEO';
  motivo: string;
  administradorId: string;
  inicio: string;
  venceEn: string | null;
  levantadaEn: string | null;
  vigente: boolean;
  version: number;
}
export interface ReviewCaseView {
  id: string;
  tipo: CaseRow['tipo'];
  jugadorId: string | null;
  estado: CaseRow['estado'];
  detectadoEn: string;
  descripcion: string;
  resueltoEn: string | null;
  version: number;
}

export type ModerationReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND' | 'INVALID_CURSOR';
    };
export type ModerationWriteResult<T> =
  | { kind: 'saved'; status: number; body: T | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

const versionOf = (value: string): number => {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1)
    throw new PersistenceInvariantError('Versión almacenada inválida.');
  return version;
};

/** In force at `at`: started, not past its end and not lifted. */
export function projectSanction(row: SanctionRow, at: Date): SanctionView {
  const live =
    row.inicio <= at &&
    (row.venceEn === null || row.venceEn > at) &&
    (row.levantadaEn === null || row.levantadaEn > at);
  return {
    id: row.id,
    jugadorId: row.jugadorId,
    tipo: row.tipo,
    motivo: row.motivo,
    administradorId: row.administradorId,
    inicio: row.inicio.toISOString(),
    venceEn: row.venceEn?.toISOString() ?? null,
    levantadaEn: row.levantadaEn?.toISOString() ?? null,
    vigente: live,
    version: versionOf(row.version),
  };
}

export function projectCase(row: CaseRow): ReviewCaseView {
  return {
    id: row.id,
    tipo: row.tipo,
    jugadorId: row.jugadorId,
    estado: row.estado,
    detectadoEn: row.detectadoEn.toISOString(),
    descripcion: row.descripcion,
    resueltoEn: row.resueltoEn?.toISOString() ?? null,
    version: versionOf(row.version),
  };
}

interface Write {
  key: string;
  requestId: string;
}

/**
 * Sanctions and inconsistency cases. Creating a sanction cancels the player's
 * attempt in progress in the same transaction, through the settlement the
 * game itself uses (no life consumed, no reward), after taking the player's
 * state lock the game writers take. Revoking never resumes anything.
 */
export class AdminModerationService {
  constructor(private readonly d: AdminModerationDependencies) {}

  private now() {
    return (this.d.clock ?? (() => new Date()))();
  }

  private identity() {
    return { identity: this.d.writes, clock: () => this.now() };
  }

  async listSanctions(
    admin: VerifiedAdmin,
    requestId: string,
    playerId: string,
    query: ModerationPageQuery,
  ): Promise<
    ModerationReadResult<{ items: SanctionView[]; nextCursor: string | null }>
  > {
    const binding = [admin.accountId.toLowerCase(), playerId];
    let after: { sanctionId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.sanctionCursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { sanctionId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, (tx, at) =>
        this.d.moderation
          .listSanctions(tx, at, playerId, query.limit, after)
          .then((page) => page && { page, at }),
      );
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
      const { page, at } = read.value;
      return {
        kind: 'ok',
        value: {
          items: page.items.map((row) => projectSanction(row, at)),
          nextCursor: page.nextPosition
            ? this.d.sanctionCursors.encode(
                page.nextPosition.sanctionId,
                binding,
              )
            : null,
        },
      };
    } catch (error) {
      if (
        after &&
        error instanceof PersistenceInvariantError &&
        error.message === 'Posición de sanciones inválida.'
      )
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  async getSanction(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<ModerationReadResult<SanctionView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx, at) => {
      const row = await this.d.moderation.getSanction(tx, id);
      return row && projectSanction(row, at);
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  async listCases(
    admin: VerifiedAdmin,
    requestId: string,
    query: CaseQuery,
  ): Promise<
    ModerationReadResult<{ items: ReviewCaseView[]; nextCursor: string | null }>
  > {
    const binding = [admin.accountId.toLowerCase(), query.estado ?? ''];
    let after: { caseId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.caseCursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { caseId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, (tx) =>
        this.d.moderation.listCases(tx, query.estado, query.limit, after),
      );
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      return {
        kind: 'ok',
        value: {
          items: read.value.items.map(projectCase),
          nextCursor: read.value.nextPosition
            ? this.d.caseCursors.encode(read.value.nextPosition.caseId, binding)
            : null,
        },
      };
    } catch (error) {
      if (
        after &&
        error instanceof PersistenceInvariantError &&
        error.message === 'Posición de casos inválida.'
      )
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  async getCase(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<ModerationReadResult<ReviewCaseView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const row = await this.d.moderation.getCase(tx, id);
      return row && projectCase(row);
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  createSanction(
    admin: VerifiedAdmin,
    input: Write & { playerId: string; fields: SanctionFields },
  ): Promise<ModerationWriteResult<SanctionView>> {
    return runSensitiveAdminWrite<SanctionView>(
      this.d.executor,
      admin,
      this.identity(),
      {
        method: 'POST',
        route: `/api/v1/admin/players/${input.playerId}/sanctions`,
        key: input.key,
        requestId: input.requestId,
        motivo: input.fields.motivo,
        fingerprint: input.fields,
        status: 201,
        run: async (tx, _first, recheck) => {
          // Same lock as the game writers: nothing answers while this decides.
          const locked = await this.d.writes.lock(tx, input.playerId);
          if (!locked) return { kind: 'not_found' };
          const at = await recheck();
          if (!at)
            return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
          const attempt = await this.d.game.lockActiveAttempt(
            tx,
            input.playerId,
          );
          // A sanction that is confirmed first leaves nothing to reward.
          if (attempt) {
            const cancelled = await recheck();
            if (!cancelled)
              return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
            await finishReservedAttempt(
              tx,
              this.d.game,
              this.d.lives,
              locked.state,
              {
                intentoId: attempt.id,
                estado: 'CANCELADO',
                motivoFinalizacion: 'SANCION',
                finalizadoEn: cancelled,
              },
              cancelled,
            );
          }
          const row = await this.d.moderation.insertSanction(tx, {
            playerId: input.playerId,
            tipo: input.fields.tipo,
            motivo: input.fields.motivo,
            administradorId: admin.accountId,
            inicio: at,
            venceEn:
              input.fields.tipo === 'TEMPORAL'
                ? new Date(at.getTime() + input.fields.duracionDias * DAY_MS)
                : null,
          });
          return { kind: 'saved', value: projectSanction(row, at) };
        },
      },
    );
  }

  revokeSanction(
    admin: VerifiedAdmin,
    input: Write & {
      sanctionId: string;
      expectedVersion: bigint;
      fields: ReasonFields;
    },
  ): Promise<ModerationWriteResult<SanctionView>> {
    return runSensitiveAdminWrite<SanctionView>(
      this.d.executor,
      admin,
      this.identity(),
      {
        method: 'POST',
        route: `/api/v1/admin/sanctions/${input.sanctionId}/revocations`,
        key: input.key,
        requestId: input.requestId,
        motivo: input.fields.motivo,
        fingerprint: input.fields,
        status: 200,
        run: async (tx, _first, recheck) => {
          const row = await this.d.moderation.lockSanction(
            tx,
            input.sanctionId,
          );
          if (!row) return { kind: 'not_found' };
          const at = await recheck();
          if (!at)
            return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
          // Lifted or ended sanctions have nothing to lift, whatever version was sent.
          if (
            row.levantadaEn !== null ||
            (row.tipo === 'TEMPORAL' &&
              row.venceEn !== null &&
              row.venceEn <= at)
          )
            return { kind: 'state_conflict' };
          if (BigInt(row.version) !== input.expectedVersion)
            return { kind: 'version_conflict' };
          const updated = await this.d.moderation.revokeSanction(
            tx,
            input.sanctionId,
            at,
          );
          return { kind: 'saved', value: projectSanction(updated, at) };
        },
      },
    );
  }

  resolveCase(
    admin: VerifiedAdmin,
    input: Write & {
      caseId: string;
      expectedVersion: bigint;
      fields: CaseResolutionFields;
    },
  ): Promise<ModerationWriteResult<ReviewCaseView>> {
    return runAdminWrite<ReviewCaseView, ReviewCaseView>(
      this.d.executor,
      admin,
      {
        method: 'POST',
        route: `/api/v1/admin/review-cases/${input.caseId}/resolutions`,
        key: input.key,
        requestId: input.requestId,
        motivo: input.fields.motivo,
        fingerprint: input.fields,
        status: 200,
        run: async (tx) => {
          const row = await this.d.moderation.lockCase(tx, input.caseId);
          if (!row) return { kind: 'not_found' };
          if (row.estado === 'RESUELTO') return { kind: 'state_conflict' };
          if (BigInt(row.version) !== input.expectedVersion)
            return { kind: 'version_conflict' };
          if (input.fields.resultado === 'CORREGIDO') {
            const matching = row.jugadorId
              ? await this.d.moderation.countCaseCorrections(
                  tx,
                  row.id,
                  row.jugadorId,
                  input.fields.correccionesIds,
                )
              : 0;
            if (matching !== input.fields.correccionesIds.length)
              return {
                kind: 'invalid',
                errors: [
                  {
                    path: '/correccionesIds',
                    code: 'CORRECTION_NOT_OF_CASE',
                    message:
                      'Cada referencia debe ser una corrección confirmada del mismo caso y jugador.',
                  },
                ],
              };
          }
          const updated = await this.d.moderation.resolveCase(tx, {
            id: row.id,
            resultado: input.fields.resultado,
            motivo: input.fields.motivo,
            at: this.now(),
          });
          return { kind: 'saved', value: projectCase(updated) };
        },
        project: (value) => value as never,
      },
    );
  }
}

/** Strong ETag of a sanction or a case: the stored version. */
export const moderationEtag = (version: number) => `"v${version}"`;
