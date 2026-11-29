import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { GameContentRepository } from '../../src/modules/content/repositories/game-content.repository.js';
import { GameEconomyRepository } from '../../src/modules/economy/repositories/game-economy.repository.js';
import { PlayerGameLives } from '../../src/modules/economy/player-game-lives.module.js';
import { GameplayRepository } from '../../src/modules/gameplay/repositories/gameplay.repository.js';
import { AttemptHeartbeatService } from '../../src/modules/gameplay/attempt-heartbeat.service.js';
import { PlayerAccountAccessService } from '../../src/modules/accounts/player-account-access.service.js';
import { PostgresPlayerProfileRepository } from '../../src/modules/accounts/repositories/player-profile.repository.js';
import { PostgresPlayerAccountStateRepository } from '../../src/modules/accounts/repositories/player-account-state.repository.js';
import { PlayerLockedSession } from '../../src/modules/security/player-locked-session.module.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import {
  playerTransactionContext,
  type VerifiedPlayer,
} from '../../src/modules/security/player-session-verifier.js';

function localTestUrl(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Falta ${name}.`);
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Solo una base local desechable criterika_prueba_*.');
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
  max: 5,
  options: '-c timezone=UTC',
  statement_timeout: 7000,
});
const admin = new Pool({
  connectionString: adminUrl.toString(),
  options: '-c timezone=UTC',
});
const runner = new TransactionRunner(pool);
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
const session = new PlayerLockedSession(
  new PostgresSessionManagementRepository(),
);
const economy = new GameEconomyRepository();
const content = new GameContentRepository();
const attempts = new GameplayRepository();
const accounts = new PlayerAccountAccessService(
  new PostgresPlayerProfileRepository(),
  new PostgresPlayerAccountStateRepository(),
);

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

it('dos señales simultáneas después del vencimiento consumen una sola vida', async () => {
  const now = new Date();
  const started = new Date(now.getTime() - 60_000);
  const created = await runner.run(
    playerTransactionContext(player, randomUUID()),
    async (tx) => {
      await session.lock(tx, player.accountId, player.sessionId);
      await economy.lockPlayerState(tx, player.accountId);
      const level = await content.lockLevelForStart(tx, uid(101));
      if (!level) throw new Error('Nivel ficticio ausente.');
      const activities = await content.findPublishedActivities(
        tx,
        level.revisionId,
      );
      return attempts.insertAttempt(tx, {
        jugadorId: player.accountId,
        nivelId: level.nivelId,
        revisionId: level.revisionId,
        zonaHoraria: 'UTC',
        iniciadoEn: started,
        gemasPrevistas: 150,
        xpPrevista: 100,
        cartaPrevistaId: null,
        actividades: activities.map((a) => ({
          actividadId: a.actividadId,
          posicionInicial: a.posicion,
        })),
        terminosIds: level.terminosIds,
        primeraEjecucion: { estadoJuego: {} },
      });
    },
  );
  const service = new AttemptHeartbeatService({
    runner,
    sessions: session,
    lives: new PlayerGameLives(economy),
    attempts,
    accounts,
    clock: () => now,
  });
  const results = await Promise.all([
    service.execute(player, created.attempt.id, randomUUID()),
    service.execute(player, created.attempt.id, randomUUID()),
  ]);
  expect(results).toEqual(
    results.map(() =>
      expect.objectContaining({
        kind: 'heartbeat',
        heartbeat: expect.objectContaining({ estado: 'ABANDONADO' }),
      }),
    ),
  );
  const saved = await runner.read((tx) =>
    economy.findPlayerState(tx, player.accountId),
  );
  expect(saved?.vidasTotales).toBe(4);
  expect(saved?.proximaRegeneracionEn).toEqual(
    new Date(now.getTime() + 3_600_000),
  );
  const attempt = await runner.read((tx) =>
    attempts.findOwnAttempt(tx, player.accountId, created.attempt.id),
  );
  expect(attempt).toMatchObject({
    estado: 'ABANDONADO',
    motivoFinalizacion: 'TIMEOUT',
    finalizadoEn: now,
  });
});
