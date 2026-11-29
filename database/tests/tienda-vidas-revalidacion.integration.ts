import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { PlayerAccountAccessService } from '../../src/modules/accounts/player-account-access.service.js';
import { projectReceiptEconomy } from '../../src/modules/economy/economy-projection.js';
import {
  LifeShopService,
  type PurchaseResult,
} from '../../src/modules/economy/life-shop.service.js';
import { PostgresEconomyReadRepository } from '../../src/modules/economy/repositories/economy-read.repository.js';
import { PostgresLifePurchaseRepository } from '../../src/modules/economy/repositories/life-purchase.repository.js';
import { PlayerAcceptanceAccessService } from '../../src/modules/legal/player-acceptance-access.service.js';
import { RegistrationLegalService } from '../../src/modules/legal/registration-legal.service.js';
import { PostgresLegalAcceptanceRepository } from '../../src/modules/legal/repositories/legal-acceptance.repository.js';
import { PostgresLegalRegistrationRepository } from '../../src/modules/legal/repositories/registration-legal.repository.js';
import type { VerifiedPlayer } from '../../src/modules/security/player-session-verifier.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness, PLAYER_ID } from './helpers/auth-harness.js';

/**
 * R1 of the PR #81 review: the purchase must authorize again with a fresh
 * server instant after every lock wait (the shared legal lock and the player
 * state lock inside purchaseOwned). Real SQL locks and an injected clock; no
 * minute actually has to pass.
 */
const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const TERMS = '00000000-0000-4000-8000-000000000101';
const PRIVACY = '00000000-0000-4000-8000-000000000102';
const MINUTE = 60_000;
const LEGAL_LOCK =
  "SELECT pg_advisory_xact_lock(hashtextextended('criterika:legal:current:v1',0))";
const LEGAL_WAITER = '%pg_advisory_xact_lock_shared%';
const STATE_LOCK =
  'SELECT cuenta_id FROM criterika.estados_jugador WHERE cuenta_id=$1 FOR UPDATE';
const STATE_WAITER = '%estados_jugador%FOR UPDATE%';

const privacy = {
  responsibleName: 'Responsable ficticio',
  contactEmail: 'ficticio@example.invalid',
  postalAddress: 'Domicilio ficticio',
};
const documents = new PostgresLegalRegistrationRepository(privacy);
let fixed: Date | null = null;
const clock = () => fixed ?? new Date();
const service = new LifeShopService({
  runner: h.runner,
  management: new PostgresSessionManagementRepository(),
  accounts: new PlayerAccountAccessService(h.profiles, h.states),
  acceptances: new PlayerAcceptanceAccessService(
    documents,
    new PostgresLegalAcceptanceRepository(
      new RegistrationLegalService(documents),
    ),
  ),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  purchases: new PostgresLifePurchaseRepository(projectReceiptEconomy),
  economy: new PostgresEconomyReadRepository(),
  clock,
});

const buy = (player: VerifiedPlayer, key = randomUUID()) =>
  service.purchase(player, {
    packageId: 'VIDA_1',
    key,
    requestId: randomUUID(),
  });

/** Bounded wait until another backend is blocked on the given statement. */
async function waitForLockWaiter(pattern: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await h.operator.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE wait_event_type='Lock' AND query LIKE $1 AND pid<>pg_backend_pid()`,
      [pattern],
    );
    if (rows[0]!.n >= 1) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('La compra no llegó a esperar el bloqueo.');
}

/**
 * Holds `lockSql` in another connection, starts the purchase, waits until it
 * blocks, runs `meanwhile` and releases the lock. The lock, the connection and
 * the pending purchase are always settled, even if the wait is not detected.
 */
async function whileBlocked(
  lockSql: string,
  params: unknown[],
  waiter: string,
  attempt: () => Promise<PurchaseResult>,
  meanwhile: () => void,
): Promise<PurchaseResult> {
  const holder = await h.operator.connect();
  let pending: Promise<PurchaseResult> | undefined;
  let failure: unknown;
  try {
    await holder.query('BEGIN');
    await holder.query(lockSql, params);
    pending = attempt();
    // Observed below; this only avoids an unhandled rejection while waiting.
    pending.catch(() => undefined);
    await waitForLockWaiter(waiter);
    meanwhile();
  } catch (error) {
    failure = error;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  const settled = await pending?.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (failure) throw failure;
  if (!settled) throw new Error('La compra no se inició.');
  if (!settled.ok) throw settled.error;
  return settled.value;
}

/** What the purchase writes, read with the operator. */
async function effects() {
  const { rows } = await h.operator.query(
    `SELECT e.gemas_saldo::int AS gemas,e.vidas_totales AS vidas,
     (SELECT count(*)::int FROM criterika.compras_vidas WHERE jugador_id=$1) AS recibos,
     (SELECT count(*)::int FROM criterika.movimientos_gemas WHERE jugador_id=$1 AND tipo='COMPRA_VIDAS') AS movimientos,
     (SELECT count(*)::int FROM criterika.controles_idempotencia WHERE cuenta_id=$1 AND ruta_normalizada='/api/v1/me/life-purchases') AS claves
     FROM criterika.estados_jugador e WHERE e.cuenta_id=$1`,
    [PLAYER_ID],
  );
  return rows[0];
}
const UNCHANGED = {
  gemas: 200,
  vidas: 3,
  recibos: 0,
  movimientos: 0,
  claves: 0,
};
const BOUGHT = { gemas: 100, vidas: 4, recibos: 1, movimientos: 1, claves: 1 };

async function sanctionFrom(start: Date) {
  await h.runner.run(
    { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
    (tx) =>
      tx.query(
        `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
         VALUES($1,$2,'TEMPORAL','Motivo privado ficticio',$3,$4,$4::timestamptz+interval '1 day')`,
        [randomUUID(), PLAYER_ID, ADMIN, start],
      ),
  );
}

async function expireSessionAt(sessionId: string, at: Date) {
  await h.operator.query(
    'UPDATE criterika.sesiones SET expira_en=$2 WHERE id=$1',
    [sessionId, at],
  );
}

let player: VerifiedPlayer;
let t0: Date;

beforeAll(() => h.prepare());
beforeEach(async () => {
  fixed = null;
  await h.reset();
  const acceptance = randomUUID();
  await h.asOperator([
    [
      `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
       VALUES($1,$2,$3,$4,true,true,now(),'192.0.2.20')`,
      [acceptance, PLAYER_ID, TERMS, PRIVACY],
    ],
    [
      'INSERT INTO criterika.aceptacion_finalidades(aceptacion_id,aviso_version_id,finalidad_codigo) VALUES($1,$2,$3)',
      [acceptance, PRIVACY, 'cuenta'],
    ],
  ]);
  // 200 gems, three lives and a regeneration that is not due yet.
  await h.operator.query(
    `UPDATE criterika.estados_jugador SET gemas_saldo=200,vidas_totales=3,
     proxima_regeneracion_en=now()+interval '1 hour' WHERE cuenta_id=$1`,
    [PLAYER_ID],
  );
  player = await h.authenticate((await h.login()).accessToken);
  t0 = new Date();
  fixed = t0;
});
afterAll(() => h.close());

describe('revalidación después de la espera legal', () => {
  it('una sesión que vence durante la espera responde AUTHENTICATION_REQUIRED y revierte todo', async () => {
    await expireSessionAt(player.sessionId, new Date(t0.getTime() + MINUTE));

    const outcome = await whileBlocked(
      LEGAL_LOCK,
      [],
      LEGAL_WAITER,
      () => buy(player),
      () => {
        fixed = new Date(t0.getTime() + 2 * MINUTE);
      },
    );

    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(await effects()).toEqual(UNCHANGED);
  });

  it('una sanción programada que entra en vigor durante la espera responde ACCOUNT_RESTRICTED y revierte todo', async () => {
    await sanctionFrom(new Date(t0.getTime() + MINUTE));

    const outcome = await whileBlocked(
      LEGAL_LOCK,
      [],
      LEGAL_WAITER,
      () => buy(player),
      () => {
        fixed = new Date(t0.getTime() + 2 * MINUTE);
      },
    );

    expect(outcome).toEqual({ kind: 'rejected', code: 'ACCOUNT_RESTRICTED' });
    expect(await effects()).toEqual(UNCHANGED);
  });

  it('control: con la misma espera y la autorización vigente, la compra se confirma una vez', async () => {
    const outcome = await whileBlocked(
      LEGAL_LOCK,
      [],
      LEGAL_WAITER,
      () => buy(player),
      () => {
        fixed = new Date(t0.getTime() + 2 * MINUTE);
      },
    );

    expect(outcome).toMatchObject({
      kind: 'purchased',
      replayed: false,
      receipt: { paqueteId: 'VIDA_1', vidasAgregadas: 1, gemasGastadas: 100 },
    });
    expect(await effects()).toEqual(BOUGHT);
  });
});

describe('revalidación después de las esperas de purchaseOwned', () => {
  it('una espera del estado económico que cruza el vencimiento de la sesión se rechaza sin efectos', async () => {
    await expireSessionAt(player.sessionId, new Date(t0.getTime() + MINUTE));

    const outcome = await whileBlocked(
      STATE_LOCK,
      [PLAYER_ID],
      STATE_WAITER,
      () => buy(player),
      () => {
        fixed = new Date(t0.getTime() + 2 * MINUTE);
      },
    );

    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(await effects()).toEqual(UNCHANGED);
  });
});

describe('replay', () => {
  it('con sesión vigente conserva el recibo original sin otro cobro, movimiento ni entrega', async () => {
    const key = randomUUID();
    const first = await buy(player, key);
    expect(first).toMatchObject({ kind: 'purchased', replayed: false });
    // Decision 4: recovering a confirmed purchase is historical, even if a
    // sanction starts afterwards; the session is still active.
    await sanctionFrom(new Date(t0.getTime() + MINUTE));
    fixed = new Date(t0.getTime() + 2 * MINUTE);

    const replay = await buy(player, key);

    expect(replay).toEqual({
      kind: 'purchased',
      replayed: true,
      receipt: first.kind === 'purchased' ? first.receipt : undefined,
    });
    expect(await effects()).toEqual(BOUGHT);
  });
});
