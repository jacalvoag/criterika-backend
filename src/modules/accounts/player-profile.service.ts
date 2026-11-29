import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import {
  PersistenceInvariantError,
  type JsonValue,
} from '../../database/persistence-values.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PlayerAccountStateSnapshot } from './repositories/player-account-state.repository.js';
import type {
  PlayerProfileChanges,
  PlayerProfileSnapshot,
  ProfileUpdateResult,
} from './repositories/player-profile.repository.js';
import { projectUserProfile, type UserProfile } from './player-profile-view.js';

/** Route of the idempotency scope; the target is always the verified account. */
export const PROFILE_ROUTE = '/api/v1/me';
/** Versions above this were never shown, so no If-Match can refer to them. */
const MAX_EXPOSED_VERSION = BigInt(Number.MAX_SAFE_INTEGER);

export type UpdateProfileResult =
  | { kind: 'updated'; profile: UserProfile; replayed: boolean }
  | {
      kind: 'rejected';
      code:
        | 'AUTHENTICATION_REQUIRED'
        | 'VERSION_CONFLICT'
        | 'IDEMPOTENCY_KEY_REUSED'
        | 'REQUEST_IN_PROGRESS'
        | 'STATE_CONFLICT';
    };

export type GetProfileResult =
  | { kind: 'profile'; profile: UserProfile }
  | { kind: 'rejected'; code: 'AUTHENTICATION_REQUIRED' };

export interface PlayerProfileDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  profiles: {
    getOwned(
      tx: PoolClient,
      accountId: string,
    ): Promise<PlayerProfileSnapshot | null>;
    updateOwned(
      tx: PoolClient,
      accountId: string,
      expectedVersion: bigint,
      changes: PlayerProfileChanges,
    ): Promise<ProfileUpdateResult>;
  };
  states: {
    getOwned(
      tx: PoolClient,
      accountId: string,
      at: Date,
    ): Promise<PlayerAccountStateSnapshot | null>;
  };
  management: {
    lockOwned(
      tx: PoolClient,
      accountId: string,
      sessionIds: string[],
    ): Promise<void>;
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  idempotency: {
    claim(
      client: PoolClient,
      identity: {
        cuentaId: string;
        sesionId: string;
        metodo: 'PATCH';
        ruta: string;
        clave: string;
      },
      body: unknown,
      now: Date,
      clock?: () => Date,
    ): Promise<IdempotencyClaim>;
    confirm(
      client: PoolClient,
      id: string,
      codigoHttp: number,
      respuesta: JsonValue,
    ): Promise<void>;
  };
  clock?: () => Date;
}

class Rejection extends Error {
  constructor(
    readonly code: Extract<UpdateProfileResult, { kind: 'rejected' }>['code'],
  ) {
    super(code);
  }
}

/**
 * Own profile of the authenticated player. The identity from the guard is only
 * a starting point: the requesting session and the account's availability are
 * checked again inside the same read snapshot as the data, and the profile
 * never depends on legal documents or on game permissions.
 */
export class PlayerProfileService {
  constructor(private readonly d: PlayerProfileDependencies) {}

  async get(player: VerifiedPlayer): Promise<GetProfileResult> {
    const clock = this.d.clock ?? (() => new Date());
    return this.d.runner.read(async (tx): Promise<GetProfileResult> => {
      const at = clock();
      if (
        !(await this.d.management.isOwnedActive(
          tx,
          player.accountId,
          player.sessionId,
          at,
        ))
      )
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      const profile = await this.d.profiles.getOwned(tx, player.accountId);
      const state = await this.d.states.getOwned(tx, player.accountId, at);
      if (!profile || !state)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      return { kind: 'profile', profile: projectUserProfile(profile, state) };
    });
  }

  /**
   * PATCH /me. Locks the account, then the requesting session, then claims the
   * key (the order of the other writers), and checks the session again after
   * every wait, before returning a recovered result. A rejected change throws,
   * so the transaction rolls back and no partial claim stays behind.
   */
  async update(
    player: VerifiedPlayer,
    input: {
      changes: PlayerProfileChanges;
      expectedVersion: bigint;
      key: string;
      requestId: string;
    },
  ): Promise<UpdateProfileResult> {
    const clock = this.d.clock ?? (() => new Date());
    try {
      return await this.d.runner.run(
        {
          requestId: input.requestId,
          tipo: 'JUGADOR',
          actorId: player.accountId,
        },
        async (tx): Promise<UpdateProfileResult> => {
          await this.d.management.lockOwned(tx, player.accountId, [
            player.sessionId,
          ]);
          // The fingerprint holds what was sent and the precondition, so a key
          // cannot serve another body or another version.
          const claim = await this.d.idempotency.claim(
            tx,
            {
              cuentaId: player.accountId,
              sesionId: player.sessionId,
              metodo: 'PATCH',
              ruta: PROFILE_ROUTE,
              clave: input.key,
            },
            {
              changes: input.changes,
              ifMatch: input.expectedVersion.toString(),
            },
            clock(),
            clock,
          );
          const at = clock();
          if (
            !(await this.d.management.isOwnedActive(
              tx,
              player.accountId,
              player.sessionId,
              at,
            ))
          )
            throw new Rejection('AUTHENTICATION_REQUIRED');
          // A recovered result is returned as it was stored, ETag included: the
          // old precondition is never compared with the current version.
          if (claim.kind === 'REPLAY')
            return {
              kind: 'updated',
              profile: claim.respuesta as unknown as UserProfile,
              replayed: true,
            };
          if (claim.kind === 'MISMATCH')
            throw new Rejection('IDEMPOTENCY_KEY_REUSED');
          if (claim.kind === 'IN_PROGRESS')
            throw new Rejection('REQUEST_IN_PROGRESS');
          if (claim.kind === 'EXPIRED') throw new Rejection('STATE_CONFLICT');
          if (input.expectedVersion > MAX_EXPOSED_VERSION)
            throw new Rejection('VERSION_CONFLICT');
          const updated = await this.d.profiles.updateOwned(
            tx,
            player.accountId,
            input.expectedVersion,
            input.changes,
          );
          if (updated.kind === 'version_conflict')
            throw new Rejection('VERSION_CONFLICT');
          if (updated.kind === 'not_found')
            throw new Rejection('AUTHENTICATION_REQUIRED');
          const state = await this.d.states.getOwned(tx, player.accountId, at);
          if (!state)
            throw new PersistenceInvariantError('Falta el estado del jugador.');
          const profile = projectUserProfile(updated.profile, state);
          await this.d.idempotency.confirm(tx, claim.id, 200, profile);
          return { kind: 'updated', profile, replayed: false };
        },
      );
    } catch (error) {
      if (error instanceof Rejection)
        return { kind: 'rejected', code: error.code };
      throw error;
    }
  }
}
