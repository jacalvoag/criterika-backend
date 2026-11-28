import type { PoolClient } from 'pg';
import type { JsonValue } from '../../database/persistence-values.js';
import type { LoginAccount } from '../accounts/repositories/login-account.repository.js';
import { serverInstant } from '../../database/persistence-checks.js';
import {
  PlayerSessionView,
  type IssuedPlayerSession,
  type PlayerSessionViewDependencies,
} from './player-session-view.js';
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

export interface PlayerLoginDependencies extends PlayerSessionViewDependencies {
  accounts: {
    findByNormalizedEmail(
      tx: PoolClient,
      email: string,
      role: 'JUGADOR',
      forUpdate?: boolean,
    ): Promise<LoginAccount | null>;
  };
  passwords: {
    verify(password: string, encoded: string): Promise<boolean>;
    hash(password: string): Promise<string>;
  };
  sessions: {
    issueForNewPlayer(
      tx: PoolClient,
      accountId: string,
      at: Date,
    ): Promise<IssuedPlayerSession>;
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

/**
 * Player credential check and session issue. The session is restricted by the
 * effective account status; login is not denied by sanctions, privacy
 * restrictions, cancellation in progress or a pending acceptance (contract).
 * An unknown account, a wrong password and an unconfirmed email are the same
 * rejection and spend one password verification.
 */
export class PlayerLoginService {
  private decoy: Promise<string> | undefined;
  private readonly view: PlayerSessionView;

  constructor(private readonly dependencies: PlayerLoginDependencies) {
    this.view = new PlayerSessionView(dependencies);
  }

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
    clock: () => Date = () => at,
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

    // Argon2 runs without a row lock. Re-read under the account lock before
    // issuing anything: a concurrent password change must win over this login.
    const current = await d.accounts.findByNormalizedEmail(
      tx,
      input.email,
      'JUGADOR',
      true,
    );
    if (
      !current ||
      current.id !== account.id ||
      current.contrasenaHash !== account.contrasenaHash ||
      current.correoConfirmadoEn === null
    )
      return { kind: 'rejected', code: 'INVALID_CREDENTIALS' };
    const issuedAt = serverInstant(clock);
    const prepared = await this.view.prepare(tx, account.id, issuedAt);
    if (!prepared.ok)
      return {
        kind: 'rejected',
        code:
          prepared.reason === 'ACCOUNT_UNAVAILABLE'
            ? 'INVALID_CREDENTIALS'
            : 'LEGAL_CONFIGURATION_MISSING',
      };
    const session = await d.sessions.issueForNewPlayer(
      tx,
      account.id,
      issuedAt,
    );
    return {
      kind: 'success',
      accountId: account.id,
      sessionId: session.sessionId,
      value: this.view.compose(prepared.view, session),
    };
  }
}
