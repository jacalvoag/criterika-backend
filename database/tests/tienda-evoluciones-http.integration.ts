import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { PostgresPlayerAccountStateRepository } from '../../src/modules/accounts/repositories/player-account-state.repository.js';
import { PostgresPlayerProfileRepository } from '../../src/modules/accounts/repositories/player-profile.repository.js';
import { PlayerAccountAccessService } from '../../src/modules/accounts/player-account-access.service.js';
import { PostgresCollectionReadRepository } from '../../src/modules/collection/repositories/collection-read.repository.js';
import { projectReceiptEconomy } from '../../src/modules/economy/economy-projection.js';
import {
  EVOLUTION_PURCHASES_ROUTE,
  EvolutionShopService,
  type EvolutionPurchaseOutcome,
} from '../../src/modules/economy/evolution-shop.service.js';
import { PostgresEvolutionPurchaseRepository } from '../../src/modules/economy/repositories/evolution-purchase.repository.js';
import type { VerifiedPlayer } from '../../src/modules/security/player-session-verifier.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { playerPersistenceFixture } from './helpers/player-persistence.fixture.js';
import { setGems } from './helpers/purchase-receipt.fixture.js';

/**
 * EvolutionShopService over the real repository, idempotency store, session
 * policy and account access, with real SQL locks and an injected clock. The
 * legal access is a pass-through: its lock and revalidation are covered by
 * tienda-vidas-revalidacion.integration.ts with the same code path. A
 * revocation cannot land during these waits: lockOwned holds the session row
 * until the purchase ends, so revoking waits for it.
 */
const {
  operator,
  runner,
  player: PLAYER,
  other: OTHER,
} = playerPersistenceFixture();
const CARD = '00000000-0000-4000-8000-000000006000';
const MISSING_CARD = '00000000-0000-4000-8000-00000000600f';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const SESSIONS: Record<string, string> = {
  [PLAYER]: '00000000-0000-4000-8000-000000000511',
  [OTHER]: '00000000-0000-4000-8000-000000000510',
};
const MINUTE = 60_000;
const STATE_LOCK =
  'SELECT cuenta_id FROM criterika.estados_jugador WHERE cuenta_id=$1 FOR UPDATE';
const STATE_WAITER = '%estados_jugador%FOR UPDATE%';

let fixed: Date | null = null;
const clock = () => fixed ?? new Date();
const service = new EvolutionShopService({
  runner,
  management: new PostgresSessionManagementRepository(),
  accounts: new PlayerAccountAccessService(
    new PostgresPlayerProfileRepository(),
    new PostgresPlayerAccountStateRepository(),
  ),
  acceptances: { authorize: async () => ({ ok: true }) },
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  purchases: new PostgresEvolutionPurchaseRepository(projectReceiptEconomy),
  cards: new PostgresCollectionReadRepository(),
  clock,
});

const as = (accountId: string): VerifiedPlayer => ({
  accountId,
  sessionId: SESSIONS[accountId]!,
  actor: { tipo: 'JUGADOR', actorId: accountId },
  identityConfirmedAt: null,
});
const buy = (
  key = randomUUID(),
  stage: 1 | 2 | 3 = 1,
  cardId = CARD,
  who = PLAYER,
) => service.purchase(as(who), { cardId, stage, key, requestId: randomUUID() });

async function effects() {
  const { rows } = await operator.query(
    `SELECT e.gemas_saldo::int AS gemas,
     (SELECT count(*)::int FROM criterika.evoluciones_obtenidas WHERE jugador_id=$1) AS evoluciones,
     (SELECT count(*)::int FROM criterika.movimientos_gemas WHERE jugador_id=$1 AND tipo='EVOLUCION') AS movimientos,
     (SELECT count(*)::int FROM criterika.controles_idempotencia WHERE cuenta_id=$1 AND ruta_normalizada=$2) AS claves
     FROM criterika.estados_jugador e WHERE e.cuenta_id=$1`,
    [PLAYER, EVOLUTION_PURCHASES_ROUTE],
  );
  return rows[0];
}
const UNCHANGED = { gemas: 450, evoluciones: 0, movimientos: 0, claves: 0 };
const BOUGHT = { gemas: 300, evoluciones: 1, movimientos: 1, claves: 1 };

async function waitForLockWaiter(pattern: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await operator.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE wait_event_type='Lock' AND query LIKE $1 AND pid<>pg_backend_pid()`,
      [pattern],
    );
    if (rows[0]!.n >= 1) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('La compra no llegó a esperar el bloqueo.');
}

/** Holds the player state lock, waits until the purchase blocks on it. */
async function whileStateLocked(
  meanwhile: () => Promise<void> | void,
): Promise<EvolutionPurchaseOutcome> {
  const holder = await operator.connect();
  let pending: Promise<EvolutionPurchaseOutcome> | undefined;
  let failure: unknown;
  try {
    await holder.query('BEGIN');
    await holder.query(STATE_LOCK, [PLAYER]);
    pending = buy();
    pending.catch(() => undefined);
    await waitForLockWaiter(STATE_WAITER);
    await meanwhile();
  } catch (error) {
    failure = error;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  if (failure) throw failure;
  if (!pending) throw new Error('La compra no se inició.');
  return pending;
}

let t0: Date;
beforeEach(async () => {
  fixed = null;
  await operator.query(
    `INSERT INTO criterika.cartas_obtenidas(jugador_id,carta_id,aprobacion_origen_id) VALUES($1,$2,'00000000-0000-4000-8000-000000008001')`,
    [PLAYER, CARD],
  );
  await setGems(operator, PLAYER, 450);
  t0 = new Date();
  fixed = t0;
});

describe('compra y comprobante', () => {
  it('compra la etapa 1 una vez y solo su propietario lee el comprobante', async () => {
    const outcome = await buy();

    expect(outcome).toMatchObject({
      kind: 'purchased',
      replayed: false,
      receipt: {
        cartaId: CARD,
        etapa: 1,
        gemasGastadas: 150,
        carta: { id: CARD, etapaActual: 1 },
        economia: { gemas: 300 },
      },
    });
    expect(await effects()).toEqual(BOUGHT);
    if (outcome.kind !== 'purchased') throw new Error('sin compra');
    expect(await service.receipt(as(PLAYER), outcome.receipt.id)).toEqual({
      kind: 'receipt',
      receipt: outcome.receipt,
    });
    expect(await service.receipt(as(OTHER), outcome.receipt.id)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('el comprobante solo expone los campos de CardView', async () => {
    const outcome = await buy();
    if (outcome.kind !== 'purchased') throw new Error('sin compra');

    expect(Object.keys(outcome.receipt.carta).sort()).toEqual(
      [
        'descripcion',
        'etapaActual',
        'evoluciones',
        'id',
        'imagenBaseMediaId',
        'nombre',
        'obtenida',
        'unidadId',
      ].sort(),
    );
  });
});

describe('idempotencia y concurrencia', () => {
  it('el mismo intento repetido devuelve el comprobante original sin otro cobro', async () => {
    const key = randomUUID();
    const first = await buy(key);
    await setGems(operator, PLAYER, 900);

    const replay = await buy(key);

    expect(replay).toEqual({
      kind: 'purchased',
      replayed: true,
      receipt: first.kind === 'purchased' ? first.receipt : undefined,
    });
    expect((await effects()).evoluciones).toBe(1);
  });

  it('la misma clave con otra etapa o carta se rechaza sin efectos', async () => {
    const key = randomUUID();
    await buy(key);

    expect(await buy(key, 2)).toEqual({
      kind: 'rejected',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await buy(key, 1, MISSING_CARD)).toEqual({
      kind: 'rejected',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await effects()).toEqual(BOUGHT);
  });

  it('dos solicitudes simultáneas con la misma clave cobran una sola vez', async () => {
    const key = randomUUID();
    const results = await Promise.all([buy(key), buy(key)]);

    expect(results.every((r) => r.kind === 'purchased')).toBe(true);
    expect(
      results.map((r) => (r.kind === 'purchased' ? r.replayed : null)).sort(),
    ).toEqual([false, true]);
    expect(await effects()).toEqual(BOUGHT);
  });

  it('dos claves distintas simultáneas por la misma etapa adquieren una sola vez', async () => {
    const results = await Promise.all([buy(), buy()]);

    expect(results.map((r) => r.kind).sort()).toEqual([
      'purchased',
      'rejected',
    ]);
    expect(results.find((r) => r.kind === 'rejected')).toEqual({
      kind: 'rejected',
      code: 'EVOLUTION_ALREADY_OWNED',
    });
    expect(await effects()).toEqual(BOUGHT);
  });
});

describe('rechazos sin escritura parcial', () => {
  it('saldo insuficiente responde INSUFFICIENT_GEMS sin cobro, adquisición ni clave', async () => {
    await setGems(operator, PLAYER, 149);

    expect(await buy()).toEqual({
      kind: 'rejected',
      code: 'INSUFFICIENT_GEMS',
    });
    expect(await effects()).toEqual({ ...UNCHANGED, gemas: 149 });
  });

  it('saltar etapa responde EVOLUTION_ORDER_REQUIRED sin efectos', async () => {
    expect(await buy(randomUUID(), 2)).toEqual({
      kind: 'rejected',
      code: 'EVOLUTION_ORDER_REQUIRED',
    });
    expect(await effects()).toEqual(UNCHANGED);
  });

  it('una etapa deshabilitada responde STATE_CONFLICT sin efectos', async () => {
    await operator.query(
      'UPDATE criterika.etapas_carta SET habilitada=false WHERE carta_id=$1 AND numero=1',
      [CARD],
    );

    expect(await buy()).toEqual({ kind: 'rejected', code: 'STATE_CONFLICT' });
    expect(await effects()).toEqual(UNCHANGED);
  });

  it('una carta visible no obtenida responde STATE_CONFLICT y una inexistente RESOURCE_NOT_FOUND', async () => {
    expect(await buy(randomUUID(), 1, CARD, OTHER)).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
    expect(await buy(randomUUID(), 1, MISSING_CARD)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(await effects()).toEqual(UNCHANGED);
  });
});

describe('revalidación después de la espera real del estado del jugador', () => {
  it('una sesión que vence durante la espera responde AUTHENTICATION_REQUIRED y revierte todo', async () => {
    await operator.query(
      'UPDATE criterika.sesiones SET expira_en=$2 WHERE id=$1',
      [SESSIONS[PLAYER], new Date(t0.getTime() + MINUTE)],
    );

    const outcome = await whileStateLocked(() => {
      fixed = new Date(t0.getTime() + 2 * MINUTE);
    });

    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(await effects()).toEqual(UNCHANGED);
  });

  it('una sanción que entra en vigor durante la espera responde ACCOUNT_RESTRICTED y revierte todo', async () => {
    await runner.run(
      { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
      (tx) =>
        tx.query(
          `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
           VALUES($1,$2,'TEMPORAL','Motivo privado ficticio',$3,$4,$4::timestamptz+interval '1 day')`,
          [randomUUID(), PLAYER, ADMIN, new Date(t0.getTime() + MINUTE)],
        ),
    );

    const outcome = await whileStateLocked(() => {
      fixed = new Date(t0.getTime() + 2 * MINUTE);
    });

    expect(outcome).toEqual({ kind: 'rejected', code: 'ACCOUNT_RESTRICTED' });
    expect(await effects()).toEqual(UNCHANGED);
  });

  it('control: con la misma espera y la autorización vigente la compra se confirma una vez', async () => {
    const outcome = await whileStateLocked(() => {
      fixed = new Date(t0.getTime() + 2 * MINUTE);
    });

    expect(outcome).toMatchObject({ kind: 'purchased', replayed: false });
    expect(await effects()).toEqual(BOUGHT);
  });
});
