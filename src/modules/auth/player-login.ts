import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import {
  resolveAccountStatus,
  type AccountAccessFacts,
  type EffectiveAccountStatus,
} from '../accounts/player-account-access.js';
import type { LoginAccount } from '../accounts/repositories/login-account.repository.js';
import type { PlayerProfileSnapshot } from '../accounts/repositories/player-profile.repository.js';
import type { PlayerAccountStateSnapshot } from '../accounts/repositories/player-account-state.repository.js';
import {
  isRegistrationMailbox,
  normalizeRegistrationEmail,
} from './registration-email.js';

export interface PlayerLoginInput {
  /** Already trimmed and lower-cased. */
  email: string;
  password: string;
}

const KEYS = ['contrasena', 'correo'];
const length = (value: string) => Array.from(value).length;

/** Contract AuthCredentials: closed object, no truncation of the password. */
export function parsePlayerLoginInput(
  body: unknown,
): { ok: true; value: PlayerLoginInput } | { ok: false } {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join() !== KEYS.join()
  )
    return { ok: false };
  const { correo, contrasena } = body as Record<string, unknown>;
  if (typeof correo !== 'string' || typeof contrasena !== 'string')
    return { ok: false };
  const email = normalizeRegistrationEmail(correo);
  if (
    correo.length > 254 ||
    !isRegistrationMailbox(email) ||
    length(contrasena) < 12 ||
    length(contrasena) > 128 ||
    contrasena.includes('\0')
  )
    return { ok: false };
  return { ok: true, value: { email, password: contrasena } };
}

export interface PlayerLoginDependencies {
  accounts: {
    findByNormalizedEmail(
      tx: PoolClient,
      email: string,
      role: 'JUGADOR',
    ): Promise<LoginAccount | null>;
  };
  passwords: {
    verify(password: string, encoded: string): Promise<boolean>;
    hash(password: string): Promise<string>;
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
  acceptances: {
    pending(
      tx: PoolClient,
      accountId: string,
    ): Promise<
      | { ok: true; pending: boolean }
      | { ok: false; reason: 'LEGAL_CONFIGURATION_MISSING' }
    >;
  };
  sessions: {
    issueForNewPlayer(
      tx: PoolClient,
      accountId: string,
      at: Date,
    ): Promise<{
      sessionId: string;
      accessToken: string;
      refreshToken: string;
      tokenType: 'Bearer';
      accessExpiresIn: number;
      sessionExpiresAt: Date;
    }>;
  };
}

export type PlayerLoginResult =
  | {
      kind: 'success';
      value: JsonValue;
      accountId: string;
      sessionId: string;
    }
  | {
      kind: 'rejected';
      code: 'INVALID_CREDENTIALS' | 'LEGAL_CONFIGURATION_MISSING';
    };

function suspensionEnd(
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
 * Player credential check and session issue. The session is restricted by the
 * effective account status; login is not denied by sanctions, privacy
 * restrictions, cancellation in progress or a pending acceptance (contract).
 * An unknown account, a wrong password and an unconfirmed email are the same
 * rejection and spend one password verification.
 */
export class PlayerLoginService {
  private decoy: Promise<string> | undefined;

  constructor(private readonly dependencies: PlayerLoginDependencies) {}

  private decoyHash(): Promise<string> {
    this.decoy ??= this.dependencies.passwords.hash(
      'señuelo-' + 'x'.repeat(24),
    );
    return this.decoy;
  }

  async login(
    tx: PoolClient,
    input: PlayerLoginInput,
    at: Date,
  ): Promise<PlayerLoginResult> {
    const d = this.dependencies;
    const account = await d.accounts.findByNormalizedEmail(
      tx,
      input.email,
      'JUGADOR',
    );
    const passwordOk = await d.passwords.verify(
      input.password,
      account ? account.contrasenaHash : await this.decoyHash(),
    );
    if (!account || !passwordOk || account.correoConfirmadoEn === null)
      return { kind: 'rejected', code: 'INVALID_CREDENTIALS' };

    const profile = await d.profiles.getOwned(tx, account.id);
    const state = await d.states.getOwned(tx, account.id, at);
    if (!profile || !state)
      return { kind: 'rejected', code: 'INVALID_CREDENTIALS' };
    const facts: AccountAccessFacts = {
      situacionOperativa: profile.situacionOperativa,
      sanciones: state.sanciones,
      finalidadesRestringidas: state.finalidadesRestringidas,
    };
    const status = resolveAccountStatus(facts);
    const acceptance = await d.acceptances.pending(tx, account.id);
    if (!acceptance.ok)
      return { kind: 'rejected', code: 'LEGAL_CONFIGURATION_MISSING' };

    const version = Number(profile.version);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new RangeError('Versión de cuenta inválida.');
    const session = await d.sessions.issueForNewPlayer(tx, account.id, at);
    return {
      kind: 'success',
      accountId: account.id,
      sessionId: session.sessionId,
      value: {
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
          version,
        },
        requiereNuevaAceptacion: acceptance.pending,
      },
    };
  }
}
