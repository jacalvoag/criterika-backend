import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { JsonValue } from '../../database/persistence-values.js';
import { AdminPageCursor } from '../security/admin-page-cursor.js';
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
import { MAX_MATCHABLE_VERSION } from '../security/admin-request.js';
import {
  projectAdminUnit,
  publicationErrors,
  unitWarnings,
  type AdminUnitView,
} from './admin-unit-view.js';
import type { AdminUnitQuery, UnitFields } from './admin-unit-request.js';
import type {
  AdminUnitRecord,
  PostgresAdminUnitRepository,
} from './repositories/admin-unit.repository.js';
import { reorderUnits } from './reorder.js';
import type { OrderedIdsViolation } from './reorder.types.js';

export const UNITS_ROUTE = '/api/v1/admin/units';

export interface AdminUnitsView {
  items: AdminUnitView[];
  nextCursor: string | null;
  versionCatalogo: number;
}

export type UnitReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'INVALID_CURSOR' | 'RESOURCE_NOT_FOUND';
    };

export type UnitWriteResult<T = AdminUnitView> =
  | { kind: 'saved'; status: number; body: T | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

export interface AdminUnitDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  units: PostgresAdminUnitRepository;
  cursors: AdminPageCursor;
  /** Instant of the write, read after every wait. */
  clock?: () => Date;
}

const REORDER_MESSAGES: Record<OrderedIdsViolation['code'], string> = {
  EMPTY_ORDER: 'La lista de unidades no puede estar vacía.',
  TOO_MANY_IDS: 'La lista excede el máximo de unidades.',
  DUPLICATE_IDS: 'La lista repite unidades.',
  MISSING_IDS: 'La lista omite unidades del catálogo.',
  UNKNOWN_IDS: 'La lista incluye unidades que no existen.',
};

/** A version beyond what can be exposed never matches: a conflict, not an SQL overflow. */
const matchable = (version: bigint) =>
  version > MAX_MATCHABLE_VERSION ? MAX_MATCHABLE_VERSION + 1n : version;

const toNumber = (value: bigint) => {
  if (value > MAX_MATCHABLE_VERSION)
    throw new PersistenceInvariantError(
      'Versión de catálogo no representable.',
    );
  return Number(value);
};

/**
 * Administrative units: two snapshot reads and six audited writes. Each unit
 * carries its own version (ETag of the detail and the edits); the list and the
 * reorder carry the catalog validator. Publication rules are the existing
 * pure ones in unit-publication.ts and reorder.ts.
 */
export class AdminUnitService {
  constructor(private readonly d: AdminUnitDependencies) {}

  private now() {
    return (this.d.clock ?? (() => new Date()))();
  }

  /** Views of units with their warnings, in two queries however many there are. */
  private async views(tx: PoolClient, units: readonly AdminUnitRecord[]) {
    const { byUnit, lastPublishedOrder } = await this.d.units.facts(
      tx,
      units.map((u) => u.id),
    );
    return units.map((u) =>
      projectAdminUnit(
        u,
        unitWarnings(u, byUnit.get(u.id)!, lastPublishedOrder),
      ),
    );
  }

  async list(
    admin: VerifiedAdmin,
    requestId: string,
    query: AdminUnitQuery,
  ): Promise<UnitReadResult<AdminUnitsView>> {
    const binding = [admin.accountId.toLowerCase()];
    let after: { unitId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.cursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { unitId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, async (tx) => {
        const page = await this.d.units.list(tx, query.limit, after);
        return { page, items: await this.views(tx, page.items) };
      });
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const { page, items } = read.value;
      return {
        kind: 'ok',
        value: {
          items,
          nextCursor: page.nextPosition
            ? this.d.cursors.encode(page.nextPosition.unitId, binding)
            : null,
          versionCatalogo: toNumber(page.catalogVersion),
        },
      };
    } catch (error) {
      if (
        after &&
        error instanceof PersistenceInvariantError &&
        error.message === 'Posición de unidades inválida.'
      )
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  async get(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<UnitReadResult<AdminUnitView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const unit = await this.d.units.get(tx, id);
      return unit ? (await this.views(tx, [unit]))[0] : null;
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  private write<T = AdminUnitView>(
    admin: VerifiedAdmin,
    spec: {
      method: 'POST' | 'PATCH' | 'DELETE';
      route: string;
      key: string;
      requestId: string;
      motivo?: string;
      fingerprint: unknown;
      status: 200 | 201 | 204;
      run: (tx: PoolClient, at: Date) => Promise<WriteOutcome<T>>;
    },
  ): Promise<AdminSaved<T>> {
    return runAdminWrite<T, T>(this.d.executor, admin, {
      ...spec,
      run: (tx) => spec.run(tx, this.now()),
      project: (value) => value as unknown as JsonValue,
    });
  }

  create(
    admin: VerifiedAdmin,
    input: { fields: UnitFields; key: string; requestId: string },
  ) {
    return this.write(admin, {
      method: 'POST',
      route: UNITS_ROUTE,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { fields: input.fields },
      status: 201,
      run: async (tx) => {
        const result = await this.d.units.create(tx, input.fields);
        if (result.kind === 'catalog_full') return { kind: 'state_conflict' };
        return {
          kind: 'saved',
          value: (await this.views(tx, [result.unit]))[0],
        };
      },
    });
  }

  update(
    admin: VerifiedAdmin,
    input: {
      id: string;
      fields: Partial<UnitFields>;
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ) {
    return this.write(admin, {
      method: 'PATCH',
      route: `${UNITS_ROUTE}/${input.id}`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        fields: input.fields,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const result = await this.d.units.update(
          tx,
          input.id,
          matchable(input.expectedVersion),
          input.fields,
        );
        return result.kind === 'saved'
          ? { kind: 'saved', value: (await this.views(tx, [result.unit]))[0] }
          : result;
      },
    });
  }

  remove(
    admin: VerifiedAdmin,
    input: {
      id: string;
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ) {
    return this.write<AdminUnitView>(admin, {
      method: 'DELETE',
      route: `${UNITS_ROUTE}/${input.id}`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: { version: input.expectedVersion.toString() },
      status: 204,
      run: (tx, at) =>
        this.d.units.remove(tx, input.id, matchable(input.expectedVersion), at),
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

  private transition(
    admin: VerifiedAdmin,
    input: Transition,
    action: 'publish' | 'disable' | 'enable',
  ) {
    return this.write(admin, {
      method: 'POST',
      route: `${UNITS_ROUTE}/${input.id}/${action}`,
      key: input.key,
      requestId: input.requestId,
      motivo: input.motivo,
      fingerprint: {
        motivo: input.motivo,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const current = await this.d.units.lockForTransition(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (current.kind !== 'locked') return current;
        const { unit } = current;
        const from =
          action === 'publish'
            ? 'BORRADOR'
            : action === 'enable'
              ? 'DESHABILITADO'
              : 'PUBLICADO';
        if (unit.estado !== from) return { kind: 'state_conflict' };
        if (action !== 'disable') {
          const errors = publicationErrors(
            unit,
            await this.d.units.factsOf(tx, unit.id),
          );
          if (errors.length > 0) return { kind: 'invalid', errors };
        }
        const updated = await this.d.units.setStatus(
          tx,
          unit.id,
          action === 'disable' ? 'DESHABILITADO' : 'PUBLICADO',
        );
        return { kind: 'saved', value: (await this.views(tx, [updated]))[0] };
      },
    });
  }

  reorder(
    admin: VerifiedAdmin,
    input: {
      ids: readonly string[];
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ) {
    return this.write<AdminUnitsView>(admin, {
      method: 'POST',
      route: `${UNITS_ROUTE}/order`,
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        ids: input.ids,
        version: input.expectedVersion.toString(),
      },
      status: 200,
      run: async (tx) => {
        const result = await this.d.units.reorder(
          tx,
          matchable(input.expectedVersion),
          input.ids,
          (current) => reorderUnits(current, input.ids),
        );
        if (result.kind === 'invalid')
          return {
            kind: 'invalid',
            errors: result.violations.map((v) => ({
              path: 'idsOrdenados',
              code: v.code,
              message: REORDER_MESSAGES[v.code],
            })),
          };
        if (result.kind !== 'saved') return result;
        return {
          kind: 'saved',
          value: {
            items: await this.views(tx, result.items),
            nextCursor: null,
            versionCatalogo: toNumber(result.catalogVersion),
          },
        };
      },
    });
  }
}

interface Transition {
  id: string;
  motivo: string;
  expectedVersion: bigint;
  key: string;
  requestId: string;
}
