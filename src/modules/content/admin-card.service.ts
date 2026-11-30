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
import type { CardFields } from './admin-card-request.js';
import {
  cardHasUnpublishedChanges,
  cardPublicationErrors,
  draftSlots,
  mediaErrors,
  projectAdminCard,
  type AdminCardView,
} from './admin-card-view.js';
import { lockUnitForLevels } from './admin-level-lock.js';
import type {
  AdminCardRecord,
  PostgresAdminCardRepository,
} from './repositories/admin-card.repository.js';

export const unitCardRoute = (unitId: string) =>
  `/api/v1/admin/units/${unitId}/card`;
export const cardRoute = (cardId: string) => `/api/v1/admin/cards/${cardId}`;

export type CardReadResult =
  | { kind: 'ok'; value: AdminCardView }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND';
    };

export type CardWriteResult =
  | {
      kind: 'saved';
      status: number;
      body: AdminCardView | null;
      replayed: boolean;
    }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };

export interface AdminCardDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  cards: PostgresAdminCardRepository;
}

const matchable = (version: bigint) =>
  version > MAX_MATCHABLE_VERSION ? MAX_MATCHABLE_VERSION + 1n : version;

interface Base {
  key: string;
  requestId: string;
}
interface Transition extends Base {
  id: string;
  motivo: string;
  expectedVersion: bigint;
}
interface StageTransition extends Transition {
  stage: number;
}

/**
 * Administrative cards. Every writer takes the unit first and then the card,
 * like the unit transitions, so none can deadlock another. The card version
 * guards publication, availability and stages; the unit version (If-Match of
 * the PUT) guards creation and edits of the draft. Creating or editing the
 * draft and changing the availability also change the unit version, because
 * the unit's warnings depend on its card.
 */
export class AdminCardService {
  constructor(private readonly d: AdminCardDependencies) {}

  private async read(
    admin: VerifiedAdmin,
    requestId: string,
    find: (tx: PoolClient) => Promise<AdminCardRecord | null>,
  ): Promise<CardReadResult> {
    const read = await this.d.reader.read(admin, requestId, find);
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: projectAdminCard(read.value) };
  }

  getByUnit(admin: VerifiedAdmin, requestId: string, unitId: string) {
    return this.read(admin, requestId, (tx) => this.d.cards.byUnit(tx, unitId));
  }

  get(admin: VerifiedAdmin, requestId: string, id: string) {
    return this.read(admin, requestId, (tx) => this.d.cards.get(tx, id));
  }

  private write(
    admin: VerifiedAdmin,
    spec: Base & {
      method: 'POST' | 'PUT';
      route: string;
      motivo?: string;
      fingerprint: unknown;
      run: (tx: PoolClient) => Promise<WriteOutcome<AdminCardView>>;
    },
  ): Promise<AdminSaved<AdminCardView>> {
    return runAdminWrite<AdminCardView, AdminCardView>(this.d.executor, admin, {
      ...spec,
      status: 200,
      project: (value) => value as unknown as JsonValue,
    });
  }

  save(
    admin: VerifiedAdmin,
    input: Base & {
      unitId: string;
      fields: CardFields;
      expectedVersion: bigint;
    },
  ) {
    return this.write(admin, {
      method: 'PUT',
      route: unitCardRoute(input.unitId),
      key: input.key,
      requestId: input.requestId,
      fingerprint: {
        fields: input.fields,
        version: input.expectedVersion.toString(),
      },
      run: async (tx) => {
        const unit = await lockUnitForLevels(
          tx,
          input.unitId,
          matchable(input.expectedVersion),
        );
        if (unit.kind !== 'locked') return unit;
        const existing = await this.d.cards.lockOfUnit(tx, input.unitId);
        const stages = new Map<number, string | null>(
          existing
            ? existing.etapas.map((e) => [e.numero, e.imagen])
            : [1, 2, 3].map((n) => [n, null]),
        );
        if (input.fields.evoluciones) {
          for (const n of [1, 2, 3]) stages.set(n, null);
          for (const e of input.fields.evoluciones)
            stages.set(e.etapa, e.imagen);
        }
        const imagenBase =
          input.fields.imagenBase === undefined
            ? (existing?.imagenBase ?? null)
            : input.fields.imagenBase;
        const slots = draftSlots({
          imagenBase,
          etapas: [...stages].map(([numero, imagen]) => ({ numero, imagen })),
        });
        const errors = mediaErrors(
          slots,
          await this.d.cards.media(tx, [...new Set(slots.map((s) => s.id))]),
        );
        if (errors.length > 0) return { kind: 'invalid', errors };
        const data = {
          nombre: input.fields.nombre,
          descripcion: input.fields.descripcion,
          imagenBase,
        };
        let card: AdminCardRecord;
        if (existing)
          card = await this.d.cards.saveDraft(tx, existing.id, {
            ...data,
            etapas: stages,
          });
        else {
          const created = await this.d.cards.create(tx, input.unitId, {
            ...data,
            etapas: new Map(
              [...stages].flatMap(([n, i]) => (i ? [[n, i] as const] : [])),
            ),
          });
          if (created.kind === 'locked') return { kind: 'structure_locked' };
          card = created.card;
        }
        await this.d.cards.bumpUnit(tx, input.unitId);
        return { kind: 'saved', value: projectAdminCard(card) };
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

  private transition(
    admin: VerifiedAdmin,
    input: Transition,
    action: 'publish' | 'disable' | 'enable',
  ) {
    return this.write(admin, {
      method: 'POST',
      route: `${cardRoute(input.id)}/${action}`,
      key: input.key,
      requestId: input.requestId,
      motivo: input.motivo,
      fingerprint: {
        motivo: input.motivo,
        version: input.expectedVersion.toString(),
      },
      run: async (tx) => {
        const locked = await this.d.cards.lock(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const { card } = locked;
        let next: AdminCardRecord;
        if (action === 'disable') {
          if (card.estado !== 'PUBLICADO') return { kind: 'state_conflict' };
          next = await this.d.cards.setStatus(tx, card.id, 'DESHABILITADO');
        } else if (action === 'enable') {
          if (card.estado !== 'DESHABILITADO' || card.publicado.nombre === null)
            return { kind: 'state_conflict' };
          next = await this.d.cards.setStatus(tx, card.id, 'PUBLICADO');
        } else {
          if (card.estado === 'DESHABILITADO')
            return { kind: 'state_conflict' };
          if (card.estado === 'PUBLICADO' && !cardHasUnpublishedChanges(card))
            return { kind: 'state_conflict' };
          const slots = draftSlots(card);
          const errors = [
            ...cardPublicationErrors(card),
            ...mediaErrors(
              slots,
              await this.d.cards.media(tx, [
                ...new Set(slots.map((s) => s.id)),
              ]),
            ),
          ];
          if (errors.length > 0) return { kind: 'invalid', errors };
          next = await this.d.cards.publish(tx, card.id);
        }
        await this.d.cards.bumpUnit(tx, card.unidadId);
        return { kind: 'saved', value: projectAdminCard(next) };
      },
    });
  }

  disableStage(admin: VerifiedAdmin, input: StageTransition) {
    return this.stage(admin, input, false);
  }
  enableStage(admin: VerifiedAdmin, input: StageTransition) {
    return this.stage(admin, input, true);
  }

  private stage(
    admin: VerifiedAdmin,
    input: StageTransition,
    enabled: boolean,
  ) {
    return this.write(admin, {
      method: 'POST',
      route: `${cardRoute(input.id)}/evolutions/${input.stage}/${enabled ? 'enable' : 'disable'}`,
      key: input.key,
      requestId: input.requestId,
      motivo: input.motivo,
      fingerprint: {
        motivo: input.motivo,
        version: input.expectedVersion.toString(),
      },
      run: async (tx) => {
        const locked = await this.d.cards.lock(
          tx,
          input.id,
          matchable(input.expectedVersion),
        );
        if (locked.kind !== 'locked') return locked;
        const current = locked.card.etapas.find(
          (e) => e.numero === input.stage,
        );
        if (!current || current.habilitada === enabled)
          return { kind: 'state_conflict' };
        const next = await this.d.cards.setStage(
          tx,
          locked.card.id,
          input.stage,
          enabled,
        );
        return { kind: 'saved', value: projectAdminCard(next) };
      },
    });
  }
}
