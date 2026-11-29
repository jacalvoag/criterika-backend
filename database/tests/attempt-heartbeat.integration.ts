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
  if (tables.rows.length !== 54)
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

async function createAttempt(started: Date) {
  return runner.run(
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
}

it('dos señales simultáneas después del vencimiento consumen una sola vida', async () => {
  const now = new Date();
  const started = new Date(now.getTime() - 60_000);
  const created = await createAttempt(started);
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

async function waitForStateLock() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE wait_event_type='Lock' AND query LIKE '%estados_jugador%FOR UPDATE%' AND pid<>pg_backend_pid()`,
    );
    if (rows[0].n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('El heartbeat no esperó el bloqueo de estado.');
}

async function withStateBlocked<T>(
  start: () => Promise<T>,
  advance: () => void,
): Promise<T> {
  const holder = await admin.connect();
  let pending: Promise<T> | undefined;
  let failure: unknown;
  try {
    await holder.query('BEGIN');
    await holder.query(
      'SELECT cuenta_id FROM criterika.estados_jugador WHERE cuenta_id=$1 FOR UPDATE',
      [player.accountId],
    );
    pending = start();
    pending.catch(() => undefined);
    await waitForStateLock();
    advance();
  } catch (error) {
    failure = error;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  const result = await pending?.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (failure) throw failure;
  if (!result) throw new Error('El heartbeat no se inició.');
  if (!result.ok) throw result.error;
  return result.value;
}

it.each([
  ['sesión vencida', true],
  ['sesión vigente', false],
])('revalida la %s después de esperar el bloqueo', async (_label, expired) => {
  const start = new Date();
  const created = await createAttempt(start);
  await admin.query('UPDATE criterika.sesiones SET expira_en=$2 WHERE id=$1', [
    player.sessionId,
    new Date(start.getTime() + 60_000),
  ]);
  let current = start;
  const service = new AttemptHeartbeatService({
    runner,
    sessions: session,
    lives: new PlayerGameLives(economy),
    attempts,
    accounts,
    clock: () => current,
  });
  const beforeLives = await runner.read((tx) =>
    economy.findPlayerState(tx, player.accountId),
  );
  const outcome = await withStateBlocked(
    () => service.execute(player, created.attempt.id, randomUUID()),
    () => {
      current = new Date(start.getTime() + (expired ? 120_000 : 10_000));
    },
  );
  if (expired) {
    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const stored = await runner.read((tx) =>
      attempts.findOwnAttempt(tx, player.accountId, created.attempt.id),
    );
    expect(stored).toMatchObject({
      estado: 'EN_CURSO',
      ultimaComunicacionEn: start,
      finalizadoEn: null,
    });
    const execution = await runner.read((tx) =>
      attempts.findCurrentExecution(tx, created.attempt.id),
    );
    expect(execution?.ejecucion.estado).toBe('EN_CURSO');
  } else {
    expect(outcome).toMatchObject({
      kind: 'heartbeat',
      heartbeat: { estado: 'EN_CURSO', servidorEn: current.toISOString() },
    });
    const stored = await runner.read((tx) =>
      attempts.findOwnAttempt(tx, player.accountId, created.attempt.id),
    );
    expect(stored?.ultimaComunicacionEn).toEqual(current);
  }
  expect(
    await runner.read((tx) => economy.findPlayerState(tx, player.accountId)),
  ).toEqual(beforeLives);
});

it('aplica una sanción que comienza mientras espera el bloqueo', async () => {
  const start = new Date();
  const created = await createAttempt(start);
  await runner.run(
    { tipo: 'ADMINISTRADOR', actorId: uid(1), requestId: randomUUID() },
    (tx) =>
      tx.query(
        `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
     VALUES($1,$2,'TEMPORAL','Motivo ficticio',$3,$4,$4::timestamptz+interval '1 day')`,
        [
          randomUUID(),
          player.accountId,
          uid(1),
          new Date(start.getTime() + 60_000),
        ],
      ),
  );
  let current = start;
  const service = new AttemptHeartbeatService({
    runner,
    sessions: session,
    lives: new PlayerGameLives(economy),
    attempts,
    accounts,
    clock: () => current,
  });
  const beforeLives = await runner.read((tx) =>
    economy.findPlayerState(tx, player.accountId),
  );
  const outcome = await withStateBlocked(
    () => service.execute(player, created.attempt.id, randomUUID()),
    () => {
      current = new Date(start.getTime() + 120_000);
    },
  );
  expect(outcome).toEqual({ kind: 'rejected', code: 'ACCOUNT_RESTRICTED' });
  expect(
    await runner.read((tx) =>
      attempts.findOwnAttempt(tx, player.accountId, created.attempt.id),
    ),
  ).toMatchObject({
    estado: 'EN_CURSO',
    ultimaComunicacionEn: start,
    finalizadoEn: null,
  });
  expect(
    await runner.read((tx) => economy.findPlayerState(tx, player.accountId)),
  ).toEqual(beforeLives);
});
