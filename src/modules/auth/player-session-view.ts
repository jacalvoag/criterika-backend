import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import {
  resolveAccountStatus,
  type AccountAccessFacts,
  type EffectiveAccountStatus,
} from '../accounts/player-account-access.js';
import type { PlayerAccountStateSnapshot } from '../accounts/repositories/player-account-state.repository.js';
import type { PlayerProfileSnapshot } from '../accounts/repositories/player-profile.repository.js';

export interface PlayerSessionViewDependencies {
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
  acceptances: {
    pending(
      tx: PoolClient,
      accountId: string,
    ): Promise<
      | { ok: true; pending: boolean }
      | { ok: false; reason: 'LEGAL_CONFIGURATION_MISSING' }
    >;
  };
}

export interface IssuedPlayerSession {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  accessExpiresIn: number;
  sessionExpiresAt: Date;
}

export interface PreparedPlayerSessionView {
  readonly profile: PlayerProfileSnapshot;
  readonly status: EffectiveAccountStatus;
  readonly facts: AccountAccessFacts;
  readonly acceptancePending: boolean;
  readonly version: number;
}

export function suspensionEnd(
  status: EffectiveAccountStatus,
  facts: AccountAccessFacts,
): string | null {
  if (status.estado !== 'SUSPENDIDA') return null;
  const ends = facts.sanciones
    .filter((s) => s.tipo === 'TEMPORAL')
    .map((s) => (s as { venceEn?: Date | null }).venceEn)
    .filter((d): d is Date => d instanceof Date);
  if (!ends.length) return null;
  return new Date(Math.max(...ends.map((d) => d.getTime()))).toISOString();
}

/**
 * Builds the contract PlayerSession body. Reads happen first so that a
 * rejection (missing account, missing legal documents) never issues tokens.
 */
export class PlayerSessionView {
  constructor(private readonly dependencies: PlayerSessionViewDependencies) {}

  async prepare(
    tx: PoolClient,
    accountId: string,
    at: Date,
  ): Promise<
    | { ok: true; view: PreparedPlayerSessionView }
    | {
        ok: false;
        reason: 'ACCOUNT_UNAVAILABLE' | 'LEGAL_CONFIGURATION_MISSING';
      }
  > {
    const d = this.dependencies;
    const profile = await d.profiles.getOwned(tx, accountId);
    const state = await d.states.getOwned(tx, accountId, at);
    if (!profile || !state) return { ok: false, reason: 'ACCOUNT_UNAVAILABLE' };
    const facts: AccountAccessFacts = {
      situacionOperativa: profile.situacionOperativa,
      sanciones: state.sanciones,
      finalidadesRestringidas: state.finalidadesRestringidas,
    };
    const acceptance = await d.acceptances.pending(tx, accountId);
    if (!acceptance.ok)
      return { ok: false, reason: 'LEGAL_CONFIGURATION_MISSING' };
    const version = Number(profile.version);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new RangeError('Versión de cuenta inválida.');
    return {
      ok: true,
      view: {
        profile,
        facts,
        status: resolveAccountStatus(facts),
        acceptancePending: acceptance.pending,
        version,
      },
    };
  }

  compose(
    view: PreparedPlayerSessionView,
    session: IssuedPlayerSession,
  ): JsonValue {
    const { profile, status, facts } = view;
    return {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      tokenType: session.tokenType,
      accessExpiresIn: session.accessExpiresIn,
      sessionExpiresAt: session.sessionExpiresAt.toISOString(),
      sessionId: session.sessionId,
      usuario: {
        id: profile.id,
        nombre: profile.nombre,
        apellidos: profile.apellidos,
        fechaNacimiento: profile.fechaNacimiento,
        correo: profile.correo,
        avatarMediaId: profile.avatarMediaId,
        estado: status.estado,
        suspensionHasta: suspensionEnd(status, facts),
        creadaEn: profile.creadaEn.toISOString(),
        version: view.version,
      },
      requiereNuevaAceptacion: view.acceptancePending,
    };
  }
}
