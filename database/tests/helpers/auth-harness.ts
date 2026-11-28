import 'reflect-metadata';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { PublicRegistrationIdempotency } from '../../../src/database/public-registration-idempotency.js';
import { TransactionRunner } from '../../../src/database/transaction-runner.js';
import {
  RegistrationJwtSigner,
  RegistrationPasswords,
} from '../../../src/infrastructure/registration/registration-crypto.js';
import { RegistrationTransactionLocks } from '../../../src/infrastructure/registration/registration-transaction-locks.js';
import { RegistrationUnitOfWork } from '../../../src/infrastructure/registration/registration-unit-of-work.js';
import { PostgresLoginAccountRepository } from '../../../src/modules/accounts/repositories/login-account.repository.js';
import { PostgresPlayerAccountStateRepository } from '../../../src/modules/accounts/repositories/player-account-state.repository.js';
import { PostgresPlayerProfileRepository } from '../../../src/modules/accounts/repositories/player-profile.repository.js';
import { PlayerLoginApplication } from '../../../src/modules/auth/player-login-application.js';
import { PlayerLoginService } from '../../../src/modules/auth/player-login.js';
import { PlayerRefreshApplication } from '../../../src/modules/auth/player-refresh-application.js';
import { PlayerRefreshService } from '../../../src/modules/auth/player-refresh.js';
import { PlayerSessionView } from '../../../src/modules/auth/player-session-view.js';
import { PlayerSessionVerifier } from '../../../src/modules/security/player-session-verifier.js';
import { PostgresPlayerSessionRepository } from '../../../src/modules/security/repositories/registration-session.repository.js';
import { PostgresSessionAccessRepository } from '../../../src/modules/security/repositories/session-access.repository.js';
import { RegistrationPlayerSessionsService } from '../../../src/modules/security/registration-player-sessions.service.js';

export const PASSWORD = 'Ejemplo-seguro-2026';
export const PLAYER_ID = '00000000-0000-4000-8000-0000000000c1';
export const OTHER_PLAYER_ID = '00000000-0000-4000-8000-0000000000c2';
export type IssuedSession = {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
};

function testUrl(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Falta base local desechable.');
  const u = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(u.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(u.pathname)
  )
    throw new Error(
      'Solo se admite PostgreSQL local desechable criterika_prueba_*.',
    );
  return u;
}

/** Shared wiring for authentication persistence tests; local disposable PostgreSQL only. */
export function authHarness() {
  const pool = new Pool({
    connectionString: testUrl('PERSISTENCE_TEST_URL').toString(),
    max: 6,
    statement_timeout: 20000,
  });
  const operator = new Pool({
    connectionString: testUrl('PERSISTENCE_TEST_ADMIN_URL').toString(),
    max: 2,
  });
  const runner = new TransactionRunner(pool);
  const passwords = new RegistrationPasswords();
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signer = new RegistrationJwtSigner(
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    'criterika-api',
    'criterika-player',
    'player-v1',
  );
  const idempotency = new PublicRegistrationIdempotency(
    Buffer.alloc(32, 11),
    Buffer.alloc(32, 22),
  );
  const sessionRepo = new PostgresPlayerSessionRepository();
  const access = new PostgresSessionAccessRepository();
  const playerSessions = new RegistrationPlayerSessionsService(
    sessionRepo,
    signer,
  );
  const profiles = new PostgresPlayerProfileRepository();
  const states = new PostgresPlayerAccountStateRepository();
  const acceptances = {
    pending: async () => ({ ok: true as const, pending: false }),
  };
  const unitOfWork = new RegistrationUnitOfWork(
    runner,
    idempotency,
    sessionRepo,
    new RegistrationTransactionLocks({} as never, {} as never),
  );
  const loginApp = new PlayerLoginApplication({
    login: new PlayerLoginService({
      accounts: new PostgresLoginAccountRepository(),
      passwords,
      profiles,
      states,
      acceptances,
      sessions: playerSessions,
    }),
    idempotency,
    unitOfWork,
  });
  const refreshApp = new PlayerRefreshApplication({
    refresh: new PlayerRefreshService({
      sessions: access,
      access: playerSessions,
      view: new PlayerSessionView({ profiles, states, acceptances }),
    }),
    idempotency,
    unitOfWork,
  });
  const makeVerifier = (clock?: () => Date) =>
    new PlayerSessionVerifier(
      {
        publicKey: signer.publicKey,
        issuer: 'criterika-api',
        audience: 'criterika-player',
        keyId: 'player-v1',
      },
      runner,
      access,
      clock,
    );
  const verifier = makeVerifier();
  let hash = '';

  async function asOperator(statements: [string, unknown[]?][]) {
    const client = await operator.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
      );
      for (const [text, params] of statements) await client.query(text, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    pool,
    operator,
    runner,
    passwords,
    signer,
    idempotency,
    access,
    sessionRepo,
    playerSessions,
    profiles,
    states,
    acceptances,
    unitOfWork,
    loginApp,
    refreshApp,
    verifier,
    makeVerifier,
    asOperator,
    async prepare() {
      hash = await passwords.hash(PASSWORD);
    },
    /** Empties the 53 tables, loads the fixture and creates two enabled players. */
    async reset() {
      const { rows } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (rows.length !== 53)
        throw new Error('Preparar la base desechable con migración 0001.');
      await operator.query(
        'TRUNCATE ' +
          rows
            .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
            .join(',') +
          ' CASCADE',
      );
      await operator.query(
        readFileSync(
          new URL('../../fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ),
      );
      const accounts: [string, string][] = [
        [PLAYER_ID, 'jugador@example.invalid'],
        [OTHER_PLAYER_ID, 'otra@example.invalid'],
      ];
      await asOperator(
        accounts.flatMap(([id, email]) => [
          [
            `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
        VALUES ($1,'JUGADOR',$2,$2,$3,'Ana','Prueba','2000-01-01',now())`,
            [id, email, hash],
          ] as [string, unknown[]],
          [
            'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
            [id],
          ] as [string, unknown[]],
        ]),
      );
    },
    async login(email = 'jugador@example.invalid'): Promise<IssuedSession> {
      const r = await loginApp.login(
        { correo: email, contrasena: PASSWORD },
        randomUUID(),
      );
      if (r.status !== 200)
        throw new Error('Inicio de sesión de prueba falló.');
      return r.body as unknown as IssuedSession;
    },
    async authenticate(token: string) {
      const r = await verifier.verify(`Bearer ${token}`);
      if (!r.ok) throw new Error('sin sesión');
      return r.player;
    },
    async session(id: string) {
      return (
        await operator.query(
          'SELECT revocada_en,identidad_confirmada_en FROM criterika.sesiones WHERE id=$1',
          [id],
        )
      ).rows[0] as {
        revocada_en: Date | null;
        identidad_confirmada_en: Date | null;
      };
    },
    async close() {
      await pool.end();
      await operator.end();
    },
  };
}
