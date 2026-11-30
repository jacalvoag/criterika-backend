import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  EVOLUTION_PURCHASES_ROUTE,
  EvolutionShopService,
  type EvolutionShopDependencies,
} from './evolution-shop.service.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const receiptId = '33333333-3333-4333-8333-333333333333';
const key = '44444444-4444-4444-8444-444444444444';
const cardId = '55555555-5555-4555-8555-555555555555';
const at = new Date('2026-11-15T19:10:00.000Z');
const player: VerifiedPlayer = {
  accountId,
  sessionId,
  actor: { tipo: 'JUGADOR', actorId: accountId },
  identityConfirmedAt: null,
};

const economia = { gemas: 300, calculadaEn: '2026-11-15T19:10:00.000Z' };
const carta = {
  id: cardId,
  unidadId: '66666666-6666-4666-8666-666666666666',
  nombre: 'Carta',
  descripcion: 'Descripción',
  obtenida: true,
  imagenBaseMediaId: '77777777-7777-4777-8777-777777777777',
  etapaActual: 1,
  evoluciones: [1, 2, 3].map((etapa) => ({
    etapa,
    costoGemas: [150, 350, 500][etapa - 1],
    obtenida: etapa === 1,
    disponible: etapa === 2,
    imagenMediaId: etapa === 1 ? '88888888-8888-4888-8888-888888888888' : null,
  })),
};
const storedReceipt = {
  id: receiptId,
  cartaId: cardId,
  etapa: 1 as const,
  gemasGastadas: 150,
  creadaEn: at,
  economia,
  // A stored snapshot may carry internal fields; the view drops them.
  carta: { ...carta, comprable: true },
};
const receiptView = {
  id: receiptId,
  cartaId: cardId,
  etapa: 1,
  gemasGastadas: 150,
  creadaEn: '2026-11-15T19:10:00.000Z',
  carta,
  economia,
};

function setup(clock: () => Date = () => at) {
  const tx = {} as PoolClient;
  const runs: { context: unknown; failed: boolean }[] = [];
  const d = {
    runner: {
      read: vi.fn(<T>(work: (tx: PoolClient) => Promise<T>) => work(tx)),
      run: vi.fn(
        async <T>(context: unknown, work: (tx: PoolClient) => Promise<T>) => {
          const entry = { context, failed: false };
          runs.push(entry);
          try {
            return await work(tx);
          } catch (error) {
            entry.failed = true;
            throw error;
          }
        },
      ),
    },
    management: {
      lockOwned: vi.fn().mockResolvedValue(undefined),
      isOwnedActive: vi.fn().mockResolvedValue(true),
    },
    accounts: {
      authorize: vi.fn().mockResolvedValue({ ok: true, estado: 'ACTIVA' }),
    },
    acceptances: {
      authorize: vi.fn().mockResolvedValue({ ok: true }),
    },
    idempotency: {
      claim: vi
        .fn<() => Promise<IdempotencyClaim>>()
        .mockResolvedValue({ kind: 'NEW', id: 'claim-1' }),
      confirm: vi.fn().mockResolvedValue(undefined),
    },
    purchases: {
      purchaseOwned: vi
        .fn()
        .mockResolvedValue({ kind: 'purchased', receipt: storedReceipt }),
      getOwned: vi.fn().mockResolvedValue(storedReceipt),
    },
    cards: {
      getOwned: vi.fn().mockResolvedValue(carta),
    },
    clock,
    newId: () => receiptId,
  };
  const service = new EvolutionShopService(
    d as unknown as EvolutionShopDependencies,
  );
  return { d, service, tx, runs };
}

const input = { cardId, stage: 1 as const, key, requestId: 'req-1' };

describe('EvolutionShopService.purchase', () => {
  it('compra la etapa en una transacción del jugador y confirma la clave con el recibo', async () => {
    const { d, service, tx, runs } = setup();

    const result = await service.purchase(player, input);

    expect(result).toEqual({
      kind: 'purchased',
      receipt: receiptView,
      replayed: false,
    });
    expect(runs).toEqual([
      {
        context: { requestId: 'req-1', tipo: 'JUGADOR', actorId: accountId },
        failed: false,
      },
    ]);
    expect(d.management.lockOwned).toHaveBeenCalledWith(tx, accountId, [
      sessionId,
    ]);
    expect(d.idempotency.claim).toHaveBeenCalledWith(
      tx,
      {
        cuentaId: accountId,
        sesionId: sessionId,
        metodo: 'POST',
        ruta: EVOLUTION_PURCHASES_ROUTE,
        clave: key,
      },
      { cartaId: cardId, etapa: 1 },
      at,
      expect.any(Function),
    );
    expect(d.acceptances.authorize).toHaveBeenCalledWith(
      tx,
      accountId,
      'PURCHASE',
      { lockCurrentDocuments: true },
    );
    expect(d.purchases.purchaseOwned).toHaveBeenCalledWith(
      tx,
      accountId,
      receiptId,
      cardId,
      1,
      expect.any(Function),
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      tx,
      'claim-1',
      201,
      receiptView,
    );
  });

  it('bloquea la sesión antes de reclamar la clave y compra después de la aceptación', async () => {
    const { d, service } = setup();
    const order: string[] = [];
    d.management.lockOwned.mockImplementation(async () => {
      order.push('lock');
    });
    d.idempotency.claim.mockImplementation(async () => {
      order.push('claim');
      return { kind: 'NEW', id: 'claim-1' };
    });
    d.acceptances.authorize.mockImplementation(async () => {
      order.push('acceptance');
      return { ok: true };
    });
    d.purchases.purchaseOwned.mockImplementation(async () => {
      order.push('purchase');
      return { kind: 'purchased', receipt: storedReceipt };
    });
    d.idempotency.confirm.mockImplementation(async () => {
      order.push('confirm');
    });

    await service.purchase(player, input);

    expect(order).toEqual([
      'lock',
      'claim',
      'acceptance',
      'purchase',
      'confirm',
    ]);
  });

  it('un reintento con la misma clave devuelve el recibo original sin comprar otra vez', async () => {
    const { d, service } = setup();
    d.idempotency.claim.mockResolvedValue({
      kind: 'REPLAY',
      codigoHttp: 201,
      respuesta: receiptView,
    } as unknown as IdempotencyClaim);

    const result = await service.purchase(player, input);

    expect(result).toEqual({
      kind: 'purchased',
      receipt: receiptView,
      replayed: true,
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    expect(d.accounts.authorize).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ] as const)(
    'la reclamación %s responde %s y revierte sin comprar',
    async (kind, code) => {
      const { d, service, runs } = setup();
      d.idempotency.claim.mockResolvedValue({
        kind,
      } as unknown as IdempotencyClaim);

      const result = await service.purchase(player, input);

      expect(result).toEqual({ kind: 'rejected', code });
      expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
      expect(runs[0]!.failed).toBe(true);
    },
  );

  it('una sesión vencida antes del replay responde AUTHENTICATION_REQUIRED', async () => {
    const { d, service } = setup();
    d.management.isOwnedActive.mockResolvedValue(false);
    d.idempotency.claim.mockResolvedValue({
      kind: 'REPLAY',
      respuesta: receiptView,
    } as unknown as IdempotencyClaim);

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it.each([
    ['ACCOUNT_UNAVAILABLE', 'AUTHENTICATION_REQUIRED'],
    ['ACCOUNT_RESTRICTED', 'ACCOUNT_RESTRICTED'],
  ] as const)('la cuenta %s responde %s sin comprar', async (reason, code) => {
    const { d, service, runs } = setup();
    d.accounts.authorize.mockResolvedValue({ ok: false, reason });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code,
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    expect(runs[0]!.failed).toBe(true);
  });

  it.each(['ACCEPTANCE_REQUIRED', 'LEGAL_CONFIGURATION_MISSING'] as const)(
    'la aceptación %s se rechaza sin comprar',
    async (reason) => {
      const { d, service } = setup();
      d.acceptances.authorize.mockResolvedValue({ ok: false, reason });

      expect(await service.purchase(player, input)).toEqual({
        kind: 'rejected',
        code: reason,
      });
      expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    },
  );

  it('revalida sesión y cuenta con un instante nuevo después de la espera legal', async () => {
    const later = new Date(at.getTime() + 60_000);
    let now = at;
    const { d, service, runs } = setup(() => now);
    d.acceptances.authorize.mockImplementation(async () => {
      now = later;
      return { ok: true };
    });
    d.management.isOwnedActive.mockImplementation(
      async (_tx: unknown, _a: unknown, _s: unknown, when: Date) =>
        when.getTime() < later.getTime(),
    );

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    expect(runs[0]!.failed).toBe(true);
  });

  it('revalida la cuenta después de purchaseOwned y revierte la compra escrita', async () => {
    const { d, service, runs } = setup();
    let bought = false;
    d.purchases.purchaseOwned.mockImplementation(async () => {
      bought = true;
      return { kind: 'purchased', receipt: storedReceipt };
    });
    d.accounts.authorize.mockImplementation(async () =>
      bought
        ? { ok: false, reason: 'ACCOUNT_RESTRICTED' }
        : { ok: true, estado: 'ACTIVA' },
    );

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'ACCOUNT_RESTRICTED',
    });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
    expect(runs[0]!.failed).toBe(true);
  });

  it.each([
    ['EVOLUTION_ALREADY_OWNED', 'EVOLUTION_ALREADY_OWNED'],
    ['EVOLUTION_ORDER_REQUIRED', 'EVOLUTION_ORDER_REQUIRED'],
    ['INSUFFICIENT_GEMS', 'INSUFFICIENT_GEMS'],
    ['EVOLUTION_DISABLED', 'STATE_CONFLICT'],
  ] as const)(
    'el rechazo %s del repositorio responde %s y revierte',
    async (reason, code) => {
      const { d, service, runs } = setup();
      d.purchases.purchaseOwned.mockResolvedValue({ kind: 'rejected', reason });

      expect(await service.purchase(player, input)).toEqual({
        kind: 'rejected',
        code,
      });
      expect(d.idempotency.confirm).not.toHaveBeenCalled();
      expect(runs[0]!.failed).toBe(true);
    },
  );

  it('una carta visible pero no obtenida responde STATE_CONFLICT', async () => {
    const { d, service } = setup();
    d.purchases.purchaseOwned.mockResolvedValue({
      kind: 'rejected',
      reason: 'CARD_NOT_OBTAINED',
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
  });

  it('una carta inexistente o no visible para el jugador responde RESOURCE_NOT_FOUND', async () => {
    const { d, service, tx } = setup();
    d.purchases.purchaseOwned.mockResolvedValue({
      kind: 'rejected',
      reason: 'CARD_NOT_OBTAINED',
    });
    d.cards.getOwned.mockResolvedValue(null);

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(d.cards.getOwned).toHaveBeenCalledWith(tx, accountId, cardId);
  });

  it('la cuenta no disponible en el repositorio responde AUTHENTICATION_REQUIRED', async () => {
    const { d, service } = setup();
    d.purchases.purchaseOwned.mockResolvedValue({ kind: 'unavailable' });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it.each(['existing', 'receipt_conflict'] as const)(
    'un resultado %s con ID del servidor es una invariante rota',
    async (kind) => {
      const { d, service } = setup();
      d.purchases.purchaseOwned.mockResolvedValue({
        kind,
        receipt: storedReceipt,
      });

      await expect(service.purchase(player, input)).rejects.toBeInstanceOf(
        PersistenceInvariantError,
      );
    },
  );
});

describe('EvolutionShopService.receipt', () => {
  it('devuelve el recibo propio con su carta y economía confirmadas', async () => {
    const { d, service, tx } = setup();

    expect(await service.receipt(player, receiptId)).toEqual({
      kind: 'receipt',
      receipt: receiptView,
    });
    expect(d.purchases.getOwned).toHaveBeenCalledWith(tx, accountId, receiptId);
  });

  it('un recibo ajeno o inexistente responde RESOURCE_NOT_FOUND', async () => {
    const { d, service } = setup();
    d.purchases.getOwned.mockResolvedValue(null);

    expect(await service.receipt(player, receiptId)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('una sesión inactiva responde AUTHENTICATION_REQUIRED sin leer', async () => {
    const { d, service } = setup();
    d.management.isOwnedActive.mockResolvedValue(false);

    expect(await service.receipt(player, receiptId)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.purchases.getOwned).not.toHaveBeenCalled();
  });
});
