import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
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
import { lockLevel, lockUnitForLevels } from './admin-level-lock.js';
import type { LevelChanges, LevelFields } from './admin-level-request.js';
import {
  levelPublicationErrors,
  projectAdminLevel,
  revisionActivities,
  toVersion,
  hasUnpublishedChanges,
  type AdminLevelView,
} from './admin-level-view.js';
import type { PostgresAdminActivityRepository } from './repositories/admin-activity.repository.js';
import type {
  AdminLevelRecord,
  PostgresAdminLevelRepository,
} from './repositories/admin-level.repository.js';
import { reorderUnitLevels } from './reorder.js';
import type { OrderedIdsViolation } from './reorder.types.js';

export const levelsRoute = (unitId: string) =>
  `/api/v1/admin/units/${unitId}/levels`;
export const levelRoute = (levelId: string) =>
  `/api/v1/admin/levels/${levelId}`;

export interface AdminLevelsView {
  items: AdminLevelView[];
  version: number;
}

export type LevelReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND';
    };

export type LevelWriteResult<T = AdminLevelView> =
  | { kind: 'saved'; status: number; body: T | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

export interface AdminLevelDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  levels: PostgresAdminLevelRepository;
  activities: PostgresAdminActivityRepository;
}

const matchable = (version: bigint) =>
  version > MAX_MATCHABLE_VERSION ? MAX_MATCHABLE_VERSION + 1n : version;

const REORDER_MESSAGES: Record<OrderedIdsViolation['code'], string> = {
  EMPTY_ORDER: 'La lista de niveles no puede estar vacía.',
  TOO_MANY_IDS: 'La lista excede el máximo de niveles.',
  DUPLICATE_IDS: 'La lista repite niveles.',
  MISSING_IDS: 'La lista omite niveles de la unidad.',
  UNKNOWN_IDS: 'La lista incluye niveles que no existen.',
};

type Action = 'publish' | 'disable' | 'enable';
interface Base {
  key: string;
  requestId: string;
}

/**
 * Administrative levels: two snapshot reads and seven audited writes. Writers
 * take the unit row first and then the level (admin-level-lock), the same
 * order as the unit transitions, so none of them can deadlock another.
 * Structure rules (order and type of levels of a used unit) come from the
 * database trigger and are reported as STRUCTURE_LOCKED.
 */
export class AdminLevelService {
  constructor(private readonly d: AdminLevelDependencies) {}

  private async views(tx: PoolClient, levels: readonly AdminLevelRecord[]) {
    const ids = levels.map((l) => l.id);
    const [activities, published] = await Promise.all([
      this.d.activities.forLevels(tx, ids),
      this.d.levels.published(tx, ids),
    ]);
    return levels.map((l) =>
      projectAdminLevel(l, activities.get(l.id) ?? [], published.get(l.id)),
    );
  }

  async listByUnit(
    admin: VerifiedAdmin,
    requestId: string,
    unitId: string,
  ): Promise<LevelReadResult<AdminLevelsView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const page = await this.d.levels.listByUnit(tx, unitId);
      return (
        page && {
          items: await this.views(tx, page.items),
          version: page.version,
        }
      );
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return {
      kind: 'ok',
      value: {
        items: read.value.items,
        version: toVersion(read.value.version),
      },
    };
  }

  async get(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<LevelReadResult<AdminLevelView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const level = await this.d.levels.get(tx, id);
      return level ? (await this.views(tx, [level]))[0] : null;
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  private write<T = AdminLevelView>(
    admin: VerifiedAdmin,
    spec: Base & {
      method: 'POST' | 'PATCH' | 'DELETE';
      route: string;
      motivo?: string;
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
      unitId: string;
      fields: LevelFields;
      expectedVersion: bigint;
    },
  ) {
    return this.write(admin, {
      method: 'POST',
      route: levelsRoute(input.unitId),
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        fields: input.fields,
        version: input.expectedVersion.toString(),
      },
      status: 201,
      run: async (tx) => {
        const unit = await lockUnitForLevels(
          tx,
          input.unitId,
          matchable(input.expectedVersion),
        );
        if (unit.kind !== 'locked') return unit;
        if (unit.fijada) return { kind: 'structure_locked' };
        if (unit.estado === 'PUBLICADO') return { kind: 'state_conflict' };
        const result = await this.d.levels.create(
          tx,
          input.unitId,
          input.fields,
        );
        if (result.kind === 'full') return { kind: 'state_conflict' };
        if (result.kind === 'locked') return { kind: 'structure_locked' };
        return {
          kind: 'saved',
          value: (await this.views(tx, [result.level]))[0],
        };
      },
    });
  }

  reorder(
    admin: VerifiedAdmin,
    input: Base & {
      unitId: string;
      ids: readonly string[];
      expectedVersion: bigint;
    },
  ) {
    return this.write<AdminLevelsView>(admin, {
      method: 'POST',
      route: `${levelsRoute(input.unitId)}/order`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        ids: input.ids,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const unit = await lockUnitForLevels(
          tx,
          input.unitId,
          matchable(input.expectedVersion),
        );
        if (unit.kind !== 'locked') return unit;
        if (unit.estado === 'PUBLICADO' && !unit.fijada)
          return { kind: 'state_conflict' };
        const current = await this.d.levels.listByUnit(tx, input.unitId);
        const verdict = reorderUnitLevels(
          { estructuraFijada: unit.fijada },
          current!.items.map((l) => l.id),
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
        const saved = await this.d.levels.reorder(
          tx,
          input.unitId,
          input.ids,
          current!.items.map((l) => l.orden),
        );
        if (saved.kind === 'locked') return { kind: 'structure_locked' };
        const after = (await this.d.levels.listByUnit(tx, input.unitId))!;
        return {
          kind: 'saved',
          value: {
            items: await this.views(tx, after.items),
            version: toVersion(after.version),
          },
        };
      },
    });
  }

  update(
    admin: VerifiedAdmin,
    input: Base & {
      id: string;
      changes: LevelChanges;
      expectedVersion: bigint;
    },
  ) {
    return this.write(admin, {
      method: 'PATCH',
      route: levelRoute(input.id),
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        changes: input.changes,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const locked = await lockLevel(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const { level } = locked;
        const typeChange =
          input.changes.tipo !== undefined && input.changes.tipo !== level.tipo;
        if (typeChange && level.unitFixed) return { kind: 'structure_locked' };
        if (typeChange && level.unitStatus === 'PUBLICADO')
          return { kind: 'state_conflict' };
        const result = await this.d.levels.update(tx, input.id, input.changes);
        if (result.kind === 'locked') return { kind: 'structure_locked' };
        if (result.kind === 'invalid') return result;
        return {
          kind: 'saved',
          value: (await this.views(tx, [result.level]))[0],
        };
      },
    });
  }

  remove(
    admin: VerifiedAdmin,
    input: Base & { id: string; expectedVersion: bigint },
  ) {
    return this.write<AdminLevelView>(admin, {
      method: 'DELETE',
      route: levelRoute(input.id),
      key: input.key,
      requestId: input.requestId,
      fingerprint: { version: input.expectedVersion.toString() },
      status: 204,
      run: async (tx) => {
        const locked = await lockLevel(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const { level } = locked;
        if (level.unitFixed) return { kind: 'structure_locked' };
        if (
          level.estado !== 'BORRADOR' ||
          level.revisionPublicadaId !== null ||
          level.unitStatus === 'PUBLICADO' ||
          (await this.d.levels.everPublished(tx, input.id))
        )
          return { kind: 'state_conflict' };
        const result = await this.d.levels.remove(tx, level);
        return result.kind === 'locked'
          ? { kind: 'structure_locked' }
          : result.kind === 'in_use'
            ? { kind: 'state_conflict' }
            : { kind: 'deleted' };
      },
    });
  }

  publish(admin: VerifiedAdmin, input: Transition) {
    return this.transition(admin, input, 'publish');
  }
  disable(admin: VerifiedAdmin, input: Transition) {
    return this.transition(admin, input, 'disable');
  }
  enable(admin: VerifiedAdmin, input: Transition) {
    return this.transition(admin, input, 'enable');
  }

  private transition(admin: VerifiedAdmin, input: Transition, action: Action) {
    return this.write(admin, {
      method: 'POST',
      route: `${levelRoute(input.id)}/${action}`,
      key: input.key,
      requestId: input.requestId,
      motivo: input.motivo,
      fingerprint: {
        motivo: input.motivo,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const locked = await lockLevel(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const { level } = locked;
        if (action === 'disable') {
          if (level.estado !== 'PUBLICADO') return { kind: 'state_conflict' };
          return this.saved(
            tx,
            await this.d.levels.setStatus(tx, input.id, 'DESHABILITADO'),
          );
        }
        if (action === 'enable') {
          if (
            level.estado !== 'DESHABILITADO' ||
            level.revisionPublicadaId === null
          )
            return { kind: 'state_conflict' };
          return this.saved(
            tx,
            await this.d.levels.setStatus(tx, input.id, 'PUBLICADO'),
          );
        }
        return this.publishDraft(tx, input.id, level.estado);
      },
    });
  }

  private async saved(
    tx: PoolClient,
    level: AdminLevelRecord,
  ): Promise<WriteOutcome<AdminLevelView>> {
    return { kind: 'saved', value: (await this.views(tx, [level]))[0] };
  }

  /** Promotes the draft to a new revision after checking every rule against locked data. */
  private async publishDraft(
    tx: PoolClient,
    id: string,
    estado: string,
  ): Promise<WriteOutcome<AdminLevelView>> {
    if (estado === 'DESHABILITADO') return { kind: 'state_conflict' };
    const level = (await this.d.levels.get(tx, id))!;
    const activities = (await this.d.activities.forLevels(tx, [id])).get(id)!;
    if (estado === 'PUBLICADO') {
      const published = (await this.d.levels.published(tx, [id])).get(id);
      if (!hasUnpublishedChanges(level, activities, published))
        return { kind: 'state_conflict' };
    }
    const errors = levelPublicationErrors(activities);
    const known = await this.d.levels.publishedTerms(tx, level.terminosIds);
    for (const term of level.terminosIds)
      if (!known.has(term))
        errors.push({
          path: `terminosIds/${term}`,
          code: 'TERM_NOT_PUBLISHED',
          message: 'El término debe existir y estar publicado.',
        });
    if (errors.length > 0) return { kind: 'invalid', errors };
    const updated = await this.d.levels.publish(
      tx,
      level,
      revisionActivities(activities),
    );
    return this.saved(tx, updated);
  }
}

interface Transition extends Base {
  id: string;
  motivo: string;
  expectedVersion: bigint;
}
