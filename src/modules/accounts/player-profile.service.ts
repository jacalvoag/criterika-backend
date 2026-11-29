import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PlayerAccountStateSnapshot } from './repositories/player-account-state.repository.js';
import type { PlayerProfileSnapshot } from './repositories/player-profile.repository.js';
import { projectUserProfile, type UserProfile } from './player-profile-view.js';

export type GetProfileResult =
  | { kind: 'profile'; profile: UserProfile }
  | { kind: 'rejected'; code: 'AUTHENTICATION_REQUIRED' };

export interface PlayerProfileDependencies {
  runner: {
    read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
  };
  profiles: {
    getOwned(
      tx: PoolClient,
      accountId: string,
    ): Promise<PlayerProfileSnapshot | null>;
  };
  states: {
    getOwned(
      tx: PoolClient,
      accountId: string,
      at: Date,
    ): Promise<PlayerAccountStateSnapshot | null>;
  };
  management: {
    isOwnedActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      at: Date,
    ): Promise<boolean>;
  };
  clock?: () => Date;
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
}
