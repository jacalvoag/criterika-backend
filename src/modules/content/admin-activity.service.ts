import { randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import { generateCrosswordBoard } from '../minigames/crossword-generation.js';
import type { RandomSource } from '../minigames/board-generation.types.js';
import { generateWordSearchBoard } from '../minigames/word-search-generation.js';
import { MAX_MATCHABLE_VERSION } from '../security/admin-request.js';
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
import {
  updateTypeErrors,
  type ActivityChanges,
  type ActivityInput,
} from './admin-activity-content.js';
import { lockLevel } from './admin-level-lock.js';
import { levelRoute } from './admin-level.service.js';
import {
  boardIsCurrent,
  projectAdminActivity,
  toVersion,
  type AdminActivityView,
  type BoardGenerationView,
} from './admin-level-view.js';
import { boardFingerprint, isBoardContent } from './board-fingerprint.js';
import type { PostgresAdminActivityRepository } from './repositories/admin-activity.repository.js';
import type { AdminActivityRecord } from './admin-activity.repository.types.js';
import { reorderLevelActivities } from './reorder.js';
import type { OrderedIdsViolation } from './reorder.types.js';

export const activityRoute = (activityId: string) =>
  `/api/v1/admin/activities/${activityId}`;

export interface AdminActivitiesView {
  items: AdminActivityView[];
  version: number;
}
/** Generation answer: the contract's BoardGeneration plus the new version of the activity (its ETag). */
export type GeneratedBoardView = BoardGenerationView & {
  versionActividad: number;
};

export type ActivityReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND';
    };
export type ActivityWriteResult<T = AdminActivityView> =
  | { kind: 'saved'; status: number; body: T | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

export interface AdminActivityDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  activities: PostgresAdminActivityRepository;
  /** Injected so generation is deterministic in tests. */
  random?: RandomSource;
}

const matchable = (version: bigint) =>
  version > MAX_MATCHABLE_VERSION ? MAX_MATCHABLE_VERSION + 1n : version;

const secureRandom: RandomSource = () => randomInt(0, 2 ** 32) / 2 ** 32;

const REORDER_MESSAGES: Record<OrderedIdsViolation['code'], string> = {
  EMPTY_ORDER: 'La lista de actividades no puede estar vacía.',
  TOO_MANY_IDS: 'La lista excede el máximo de actividades.',
  DUPLICATE_IDS: 'La lista repite actividades.',
  MISSING_IDS: 'La lista omite actividades del nivel.',
  UNKNOWN_IDS: 'La lista incluye actividades que no existen.',
};

interface Base {
  key: string;
  requestId: string;
}

/**
 * Administrative activities and their boards. Activity writes lock the unit,
 * the level and the activity in that order. Editing an activity also raises
 * the version of its level, because the level shows its draft activities.
 */
export class AdminActivityService {
  constructor(private readonly d: AdminActivityDependencies) {}

  async listByLevel(
    admin: VerifiedAdmin,
    requestId: string,
    levelId: string,
  ): Promise<ActivityReadResult<AdminActivitiesView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const level = await tx.query<{ version: string }>(
        'SELECT version::text FROM criterika.niveles WHERE id=$1',
        [levelId],
      );
      if (!level.rows[0]) return null;
      const items = (await this.d.activities.forLevels(tx, [levelId])).get(
        levelId,
      )!;
      return { items, version: BigInt(level.rows[0].version) };
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return {
      kind: 'ok',
      value: {
        items: read.value.items.map(projectAdminActivity),
        version: toVersion(read.value.version),
      },
    };
  }

  async get(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<ActivityReadResult<AdminActivityView>> {
    const read = await this.d.reader.read(admin, requestId, (tx) =>
      this.d.activities.get(tx, id),
    );
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: projectAdminActivity(read.value) };
  }

  private write<T = AdminActivityView>(
    admin: VerifiedAdmin,
    spec: Base & {
      method: 'POST' | 'PATCH' | 'DELETE';
      route: string;
      fingerprint: unknown;
      status: 200 | 201 | 204;
      run: (tx: PoolClient) => Promise<WriteOutcome<T>>;
    },
  ): Promise<AdminSaved<T>> {
    return runAdminWrite<T, T>(this.d.executor, admin, {
      ...spec,
      project: (value) => value as unknown as JsonValue,
    });
  }

  create(
    admin: VerifiedAdmin,
    input: Base & {
      levelId: string;
      value: ActivityInput;
      expectedVersion: bigint;
    },
  ) {
    return this.write(admin, {
      method: 'POST',
      route: `${levelRoute(input.levelId)}/activities`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        value: input.value,
        version: input.expectedVersion.toString(),
      },
      status: 201,
      run: async (tx) => {
        const locked = await lockLevel(
          tx,
          input.levelId,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const result = await this.d.activities.create(
          tx,
          input.levelId,
          input.value,
        );
        if (result.kind === 'full') return { kind: 'state_conflict' };
        return { kind: 'saved', value: projectAdminActivity(result.activity) };
      },
    });
  }

  reorder(
    admin: VerifiedAdmin,
    input: Base & {
      levelId: string;
      ids: readonly string[];
      expectedVersion: bigint;
    },
  ) {
    return this.write<AdminActivitiesView>(admin, {
      method: 'POST',
      route: `${levelRoute(input.levelId)}/activities/order`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        ids: input.ids,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const locked = await lockLevel(
          tx,
          input.levelId,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const current = (
          await this.d.activities.forLevels(tx, [input.levelId])
        ).get(input.levelId)!;
        const verdict = reorderLevelActivities(
          current.map((a) => a.id),
          input.ids,
        );
        if (!verdict.ok) {
          if (verdict.code === 'STRUCTURE_LOCKED')
            return { kind: 'structure_locked' };
          return {
            kind: 'invalid',
            errors: verdict.violations.map((v) => ({
              path: 'idsOrdenados',
              code: v.code,
              message: REORDER_MESSAGES[v.code],
            })),
          };
        }
        await this.d.activities.reorder(tx, input.levelId, input.ids);
        const after = (
          await this.d.activities.forLevels(tx, [input.levelId])
        ).get(input.levelId)!;
        const level = await tx.query<{ version: string }>(
          'SELECT version::text FROM criterika.niveles WHERE id=$1',
          [input.levelId],
        );
        return {
          kind: 'saved',
          value: {
            items: after.map(projectAdminActivity),
            version: toVersion(BigInt(level.rows[0].version)),
          },
        };
      },
    });
  }

  update(
    admin: VerifiedAdmin,
    input: Base & {
      id: string;
      changes: ActivityChanges;
      expectedVersion: bigint;
    },
  ) {
    return this.write(admin, {
      method: 'PATCH',
      route: activityRoute(input.id),
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        changes: input.changes,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const locked = await this.d.activities.lock(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const errors = updateTypeErrors(input.changes, locked.activity.tipo);
        if (errors.length > 0) return { kind: 'invalid', errors };
        return {
          kind: 'saved',
          value: projectAdminActivity(
            await this.d.activities.update(tx, locked.activity, input.changes),
          ),
        };
      },
    });
  }

  remove(
    admin: VerifiedAdmin,
    input: Base & { id: string; expectedVersion: bigint },
  ) {
    return this.write<AdminActivityView>(admin, {
      method: 'DELETE',
      route: activityRoute(input.id),
      key: input.key,
      requestId: input.requestId,
      fingerprint: { version: input.expectedVersion.toString() },
      status: 204,
      run: async (tx) => {
        const locked = await this.d.activities.lock(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        await this.d.activities.retire(tx, locked.activity);
        return { kind: 'deleted' };
      },
    });
  }

  generate(
    admin: VerifiedAdmin,
    input: Base & { id: string; expectedVersion: bigint },
  ) {
    const random = this.d.random ?? secureRandom;
    return this.write<GeneratedBoardView>(admin, {
      method: 'POST',
      route: `${activityRoute(input.id)}/board-generations`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { version: input.expectedVersion.toString() },
      status: 201,
      run: async (tx) => {
        const locked = await this.d.activities.lock(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const { activity } = locked;
        const content = activity.contenido;
        if (!isBoardContent(content)) return { kind: 'state_conflict' };
        const words = content.palabras.map((w) => ({
          id: w.id,
          palabra: w.palabra,
        }));
        const result =
          content.tipo === 'SOPA_LETRAS'
            ? generateWordSearchBoard(words, content.tablero, random)
            : generateCrosswordBoard(words, content.tablero, random);
        if (!result.ok)
          return {
            kind: 'invalid',
            errors: [
              {
                path: 'contenido',
                code: result.reason,
                message:
                  'No se encontró una distribución válida; ajusta las palabras o el tamaño, o genera de nuevo.',
              },
            ],
          };
        await this.d.activities.insertGeneration(
          tx,
          activity.id,
          activity.version,
          { tipo: result.board.tipo, distribucion: result.board },
          boardFingerprint(content),
        );
        await this.d.activities.bumpLevel(tx, activity.nivelId);
        const fresh = (await this.d.activities.get(tx, activity.id))!;
        const view = projectAdminActivity(fresh).generacion;
        if (!view) return { kind: 'state_conflict' };
        return {
          kind: 'saved',
          value: { ...view, versionActividad: toVersion(fresh.version) },
        };
      },
    });
  }

  approve(
    admin: VerifiedAdmin,
    input: Base & { id: string; generationId: string; expectedVersion: bigint },
  ) {
    return this.write(admin, {
      method: 'POST',
      route: `${activityRoute(input.id)}/board-approval`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        generationId: input.generationId,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const locked = await this.d.activities.lock(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const { activity } = locked;
        if (!isBoardContent(activity.contenido))
          return { kind: 'state_conflict' };
        const generation = await this.d.activities.generation(
          tx,
          activity.id,
          input.generationId,
        );
        if (!generation)
          return {
            kind: 'invalid',
            errors: [
              {
                path: 'generacionId',
                code: 'GENERATION_UNKNOWN',
                message: 'La generación no existe para esta actividad.',
              },
            ],
          };
        const current = boardFingerprint(activity.contenido);
        if (
          !generation.huella.equals(current) ||
          activity.generacionAprobadaId === input.generationId
        )
          return { kind: 'state_conflict' };
        await this.d.activities.approve(tx, activity.id, input.generationId);
        await this.d.activities.bumpLevel(tx, activity.nivelId);
        const fresh = (await this.d.activities.get(
          tx,
          activity.id,
        )) as AdminActivityRecord;
        if (!boardIsCurrent(fresh)) return { kind: 'state_conflict' };
        return { kind: 'saved', value: projectAdminActivity(fresh) };
      },
    });
  }
}
