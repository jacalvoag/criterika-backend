import type { PoolClient } from 'pg';
import type { PlayerAccountStateSnapshot } from './repositories/player-account-state.repository.js';
import type { PlayerProfileSnapshot } from './repositories/player-profile.repository.js';
import {
  decideAccountAccess,
  resolveAccountStatus,
  type AccountAccessDecision,
  type EffectiveAccountStatus,
  type PlayerOperation,
} from './player-account-access.js';

interface ProfileReader {
  getOwned(
    tx: PoolClient,
    authenticatedPlayerId: string,
  ): Promise<Pick<PlayerProfileSnapshot, 'situacionOperativa'> | null>;
}
interface AccountStateReader {
  getOwned(
    tx: PoolClient,
    authenticatedPlayerId: string,
    at: Date,
  ): Promise<PlayerAccountStateSnapshot | null>;
}

export type PlayerAccountAccessResult =
  AccountAccessDecision | { ok: false; reason: 'ACCOUNT_UNAVAILABLE' };

/**
 * Public accounts capability. Receives the identity verified by security and
 * the caller's transaction: commands pass their locked READ COMMITTED client,
 * views pass a TransactionRunner.read client. `at` is the server instant.
 */
export class PlayerAccountAccessService {
  constructor(
    private readonly profiles: ProfileReader,
    private readonly states: AccountStateReader,
  ) {}

  async status(
    tx: PoolClient,
    authenticatedPlayerId: string,
    at: Date,
  ): Promise<EffectiveAccountStatus | null> {
    const profile = await this.profiles.getOwned(tx, authenticatedPlayerId);
    if (!profile) return null;
    const state = await this.states.getOwned(tx, authenticatedPlayerId, at);
    if (!state) return null;
    return resolveAccountStatus({
      situacionOperativa: profile.situacionOperativa,
      sanciones: state.sanciones,
      finalidadesRestringidas: state.finalidadesRestringidas,
    });
  }

  async authorize(
    tx: PoolClient,
    authenticatedPlayerId: string,
    operation: PlayerOperation,
    at: Date,
  ): Promise<PlayerAccountAccessResult> {
    const status = await this.status(tx, authenticatedPlayerId, at);
    if (!status) return { ok: false, reason: 'ACCOUNT_UNAVAILABLE' };
    return decideAccountAccess(status, operation);
  }
}
