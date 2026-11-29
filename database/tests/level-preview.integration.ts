import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { LevelPreviewService } from '../../src/modules/content/level-preview.service.js';
import {
  PlayerLearningPathReader,
  PlayerLevelPreviewReader,
} from '../../src/modules/content/player-learning-path.module.js';
import { GameContentRepository } from '../../src/modules/content/repositories/game-content.repository.js';
import { PlayerLivesReader } from '../../src/modules/economy/player-lives-reader.module.js';
import { GameEconomyRepository } from '../../src/modules/economy/repositories/game-economy.repository.js';
import { PlayerActiveAttemptReader } from '../../src/modules/gameplay/player-active-attempt.module.js';
import { GameplayRepository } from '../../src/modules/gameplay/repositories/gameplay.repository.js';
import type { VerifiedPlayer } from '../../src/modules/security/player-session-verifier.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { PlayerAccountAccessService } from '../../src/modules/accounts/player-account-access.service.js';
import { PostgresPlayerProfileRepository } from '../../src/modules/accounts/repositories/player-profile.repository.js';
import { PostgresPlayerAccountStateRepository } from '../../src/modules/accounts/repositories/player-account-state.repository.js';

function localTestUrl(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Falta ${name}.`);
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error(
      'Solo se admite una base local desechable criterika_prueba_*.',
    );
  return url;
}
const appUrl = localTestUrl('PERSISTENCE_TEST_URL');
const adminUrl = localTestUrl('PERSISTENCE_TEST_ADMIN_URL');
if (
  appUrl.host !== adminUrl.host ||
  appUrl.pathname !== adminUrl.pathname ||
  appUrl.username === adminUrl.username
)
  throw new Error(
    'Operador y aplicación deben usar la misma base con logins separados.',
  );
const pool = new Pool({
  connectionString: appUrl.toString(),
  options: '-c timezone=UTC',
});
const admin = new Pool({
  connectionString: adminUrl.toString(),
  options: '-c timezone=UTC',
});
const runner = new TransactionRunner(pool);
const content = new GameContentRepository();
const fixture = readFileSync(
  new URL('../fixtures/01_flujo_jugable.sql', import.meta.url),
  'utf8',
);
const uid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const player: VerifiedPlayer = {
  accountId: uid(10),
  sessionId: uid(510),
  actor: { tipo: 'JUGADOR', actorId: uid(10) },
  identityConfirmedAt: null,
};

beforeEach(async () => {
  const tables = await admin.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
  );
  if (tables.rows.length !== 53)
    throw new Error('Aplicar migraciones primero.');
  const identifiers = tables.rows.map(
    ({ tablename }) => 'criterika."' + tablename.replaceAll('"', '""') + '"',
  );
  await admin.query(
    'TRUNCATE ' + identifiers.join(',') + ' RESTART IDENTITY CASCADE',
  );
  await admin.query(fixture);
});
afterAll(async () => {
  await pool.end();
  await admin.end();
});

function createService() {
  return new LevelPreviewService({
    runner,
    sessions: new PostgresSessionManagementRepository(),
    path: new PlayerLearningPathReader(content),
    levels: new PlayerLevelPreviewReader(content),
    lives: new PlayerLivesReader(new GameEconomyRepository()),
    attempts: new PlayerActiveAttemptReader(new GameplayRepository()),
    accounts: new PlayerAccountAccessService(
      new PostgresPlayerProfileRepository(),
      new PostgresPlayerAccountStateRepository(),
    ),
    legal: { pending: async () => ({ ok: true, pending: false }) },
    clock: () => new Date(),
  });
}

it('lee el nivel publicado del titular con repositorios PostgreSQL y no revela las soluciones', async () => {
  const service = createService();
  const result = await service.get(player, uid(101));
  expect(result).toMatchObject({
    kind: 'preview',
    preview: {
      unidadId: uid(100),
      puedeIniciar: true,
      recompensa: { gemas: 150, xp: 100, primeraAprobacionPendiente: true },
    },
  });
  expect(JSON.stringify(result)).not.toContain('opcionCorrectaId');
  expect(JSON.stringify(result)).not.toContain('parejas');
});

it('rechaza una sesión ajena y mantiene el prerrequisito del siguiente nivel', async () => {
  const service = createService();
  const before = await admin.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM criterika.intentos_nivel',
  );
  const otherSession = { ...player, sessionId: uid(511) };
  expect(await service.get(otherSession, uid(101))).toEqual({
    kind: 'rejected',
    code: 'AUTHENTICATION_REQUIRED',
  });
  const result = await service.get(player, uid(102));
  expect(result).toMatchObject({
    kind: 'preview',
    preview: { puedeIniciar: false, motivosBloqueo: ['PRERREQUISITO'] },
  });
  const attempts = await admin.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM criterika.intentos_nivel',
  );
  expect(attempts.rows[0].count).toBe(before.rows[0].count);
});
