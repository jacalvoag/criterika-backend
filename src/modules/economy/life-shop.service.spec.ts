import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  LIFE_PURCHASES_ROUTE,
  LifeShopService,
  type LifeShopDependencies,
} from './life-shop.service.js';
import type { PlayerStateRow } from './repositories/game-economy.repository.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const receiptId = '33333333-3333-4333-8333-333333333333';
const key = '44444444-4444-4444-8444-444444444444';
const at = new Date('2026-11-15T19:10:00.000Z');
const player: VerifiedPlayer = {
  accountId,
  sessionId,
  actor: { tipo: 'JUGADOR', actorId: accountId },
  identityConfirmedAt: null,
};

function state(overrides: Partial<PlayerStateRow> = {}): PlayerStateRow {
  return {
    cuentaId: accountId,
    gemasSaldo: 150,
    xpTotal: 100,
    vidasTotales: 1,
    proximaRegeneracionEn: new Date('2026-11-15T20:00:00.000Z'),
    rachaContadorHito: 1,
    rachaUltimoDia: '2026-11-15',
    rachaZona: 'America/Mexico_City',
    ...overrides,
  } as PlayerStateRow;
}

const economia = {
  gemas: 0,
  xp: 100,
  vidas: {
    totales: 4,
    disponibles: 4,
    reservadas: 0,
    maximo: 5,
    proximaRegeneracionEn: '2026-11-15T20:00:00.000Z',
  },
  racha: {
    dias: 1,
    ultimaFechaLocalAprobada: '2026-11-15',
    zonaHoraria: 'America/Mexico_City',
  },
  calculadaEn: '2026-11-15T19:10:00.000Z',
};
const storedReceipt = {
  id: receiptId,
  paqueteId: 'VIDAS_3' as const,
  vidasAgregadas: 3,
  gemasGastadas: 150,
  creadaEn: at,
  economia,
};
const receiptView = {
  id: receiptId,
  paqueteId: 'VIDAS_3',
  vidasAgregadas: 3,
  gemasGastadas: 150,
  creadaEn: '2026-11-15T19:10:00.000Z',
  economia,
};

function setup() {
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
      status: vi
        .fn()
        .mockResolvedValue({ estado: 'ACTIVA', restricciones: [] }),
      authorize: vi.fn().mockResolvedValue({ ok: true, estado: 'ACTIVA' }),
    },
    acceptances: {
      pending: vi.fn().mockResolvedValue({ ok: true, pending: false }),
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
    economy: {
      getOwned: vi
        .fn()
        .mockResolvedValue({ estadoJugador: state(), reservadas: 0 }),
    },
    clock: () => at,
    newId: () => receiptId,
  };
  const service = new LifeShopService(d as unknown as LifeShopDependencies);
  return { d, service, tx, runs };
}

describe('LifeShopService.packages', () => {
  it('lista los tres paquetes del contrato con disponibilidad y la economía actual', async () => {
    const { service } = setup();

    const result = await service.packages(player);

    expect(result).toEqual({
      kind: 'packages',
      view: {
        paquetes: [
          {
            id: 'VIDA_1',
            vidas: 1,
            costoGemas: 100,
            disponible: true,
            motivosBloqueo: [],
          },
          {
            id: 'VIDAS_3',
            vidas: 3,
            costoGemas: 150,
            disponible: true,
            motivosBloqueo: [],
          },
          {
            id: 'VIDAS_5',
            vidas: 5,
            costoGemas: 250,
            disponible: false,
            motivosBloqueo: ['SALDO_INSUFICIENTE', 'LIMITE_VIDAS'],
          },
        ],
        economia: {
          gemas: 150,
          xp: 100,
          vidas: {
            totales: 1,
            disponibles: 1,
            reservadas: 0,
            maximo: 5,
            proximaRegeneracionEn: '2026-11-15T20:00:00.000Z',
          },
          racha: {
            dias: 1,
            ultimaFechaLocalAprobada: '2026-11-15',
            zonaHoraria: 'America/Mexico_City',
          },
          calculadaEn: '2026-11-15T19:10:00.000Z',
        },
      },
    });
  });

  it('marca sanción, privacidad y aceptación pendiente en todos los paquetes', async () => {
    const { d, service } = setup();
    d.accounts.status.mockResolvedValue({
      estado: 'SUSPENDIDA',
      restricciones: ['PRIVACIDAD'],
    });
    d.acceptances.pending.mockResolvedValue({ ok: true, pending: true });
    d.economy.getOwned.mockResolvedValue({
      estadoJugador: state({ gemasSaldo: 1000, vidasTotales: 0 }),
      reservadas: 0,
    });

    const result = await service.packages(player);

    expect(result.kind === 'packages' && result.view.paquetes).toEqual(
      ['VIDA_1', 'VIDAS_3', 'VIDAS_5'].map((id) =>
        expect.objectContaining({
          id,
          disponible: false,
          motivosBloqueo: ['SANCION', 'ACEPTACION_REQUERIDA', 'PRIVACIDAD'],
        }),
      ),
    );
  });

  it('la vida reservada cuenta para el límite', async () => {
    const { d, service } = setup();
    d.economy.getOwned.mockResolvedValue({
      estadoJugador: state({ gemasSaldo: 1000, vidasTotales: 5 }),
      reservadas: 1,
    });

    const result = await service.packages(player);

    expect(
      result.kind === 'packages' &&
        result.view.paquetes.map((p) => p.motivosBloqueo),
    ).toEqual([['LIMITE_VIDAS'], ['LIMITE_VIDAS'], ['LIMITE_VIDAS']]);
  });

  it('una sesión que ya no está activa responde AUTHENTICATION_REQUIRED', async () => {
    const { d, service } = setup();
    d.management.isOwnedActive.mockResolvedValue(false);

    expect(await service.packages(player)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.economy.getOwned).not.toHaveBeenCalled();
  });

  it('sin documentos legales vigentes responde LEGAL_CONFIGURATION_MISSING', async () => {
    const { d, service } = setup();
    d.acceptances.pending.mockResolvedValue({
      ok: false,
      reason: 'LEGAL_CONFIGURATION_MISSING',
    });

    expect(await service.packages(player)).toEqual({
      kind: 'rejected',
      code: 'LEGAL_CONFIGURATION_MISSING',
    });
  });

  it('un estado de jugador ausente es un error del servidor', async () => {
    const { d, service } = setup();
    d.economy.getOwned.mockResolvedValue(null);

    await expect(service.packages(player)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });
});

describe('LifeShopService.purchase', () => {
  const input = { packageId: 'VIDAS_3' as const, key, requestId: 'req-1' };

  it('compra en una transacción: bloqueo, clave, sesión, capacidades y compra, en ese orden', async () => {
    const { d, service, tx, runs } = setup();
    const order: string[] = [];
    for (const [name, fn] of Object.entries({
      lock: d.management.lockOwned,
      claim: d.idempotency.claim,
      session: d.management.isOwnedActive,
      account: d.accounts.authorize,
      acceptance: d.acceptances.authorize,
      purchase: d.purchases.purchaseOwned,
      confirm: d.idempotency.confirm,
    }))
      fn.mockImplementation(
        (
          (original) =>
          (...args: unknown[]) => {
            order.push(name);
            return original(...args);
          }
        )(fn.getMockImplementation()!),
      );

    const result = await service.purchase(player, input);

    expect(result).toEqual({
      kind: 'purchased',
      receipt: receiptView,
      replayed: false,
    });
    expect(order).toEqual([
      'lock',
      'claim',
      'session',
      'account',
      'acceptance',
      'session',
      'account',
      'purchase',
      'session',
      'account',
      'confirm',
    ]);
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
        ruta: LIFE_PURCHASES_ROUTE,
        clave: key,
      },
      { paqueteId: 'VIDAS_3' },
      at,
      expect.any(Function),
    );
    expect(d.accounts.authorize).toHaveBeenCalledWith(
      tx,
      accountId,
      'PURCHASE',
      at,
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
      'VIDAS_3',
      expect.any(Function),
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      tx,
      'claim-1',
      201,
      receiptView,
    );
  });

  it('un replay devuelve el recibo guardado sin volver a comprar', async () => {
    const { d, service } = setup();
    d.idempotency.claim.mockResolvedValue({
      kind: 'REPLAY',
      codigoHttp: 201,
      respuesta: receiptView,
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'purchased',
      receipt: receiptView,
      replayed: true,
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ] as const)('una clave %s responde %s y no compra', async (kind, code) => {
    const { d, service, runs } = setup();
    d.idempotency.claim.mockResolvedValue({ kind } as IdempotencyClaim);

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code,
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    expect(runs[0].failed).toBe(true);
  });

  it('la sesión se revalida después de la espera del bloqueo, también antes de un replay', async () => {
    const { d, service } = setup();
    d.management.isOwnedActive.mockResolvedValue(false);
    d.idempotency.claim.mockResolvedValue({
      kind: 'REPLAY',
      codigoHttp: 201,
      respuesta: receiptView,
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  describe('revalidación con un instante nuevo después de las esperas', () => {
    /** Each reading of the server clock is one minute after the previous one. */
    function ticking(d: ReturnType<typeof setup>['d']) {
      let n = 0;
      d.clock = () => new Date(at.getTime() + n++ * 60_000);
    }
    const minute = (n: number) => new Date(at.getTime() + n * 60_000);

    it('la sesión y la cuenta se autorizan otra vez tras la espera legal y tras purchaseOwned, sin reutilizar el instante previo', async () => {
      const { d } = setup();
      ticking(d);
      const service = new LifeShopService(d as unknown as LifeShopDependencies);

      await service.purchase(player, input);

      // claim (0), first check (1), after the legal wait (2), after the purchase (3).
      expect(
        d.management.isOwnedActive.mock.calls.map((c: unknown[]) => c[3]),
      ).toEqual([minute(1), minute(2), minute(3)]);
      expect(
        d.accounts.authorize.mock.calls.map((c: unknown[]) => c[3]),
      ).toEqual([minute(1), minute(2), minute(3)]);
    });

    it.each([
      ['la sesión vence durante la espera legal', 'session', 2],
      ['una sanción entra en vigor durante la espera legal', 'account', 2],
    ] as const)('%s: rechaza sin comprar', async (_, check, call) => {
      const { d, service, runs } = setup();
      if (check === 'session')
        d.management.isOwnedActive.mockImplementation(
          async () => d.management.isOwnedActive.mock.calls.length < call,
        );
      else
        d.accounts.authorize.mockImplementation(async () =>
          d.accounts.authorize.mock.calls.length < call
            ? { ok: true, estado: 'ACTIVA' }
            : { ok: false, reason: 'ACCOUNT_RESTRICTED', estado: 'SUSPENDIDA' },
        );

      expect(await service.purchase(player, input)).toEqual({
        kind: 'rejected',
        code:
          check === 'session'
            ? 'AUTHENTICATION_REQUIRED'
            : 'ACCOUNT_RESTRICTED',
      });
      expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
      expect(runs[0].failed).toBe(true);
    });

    it.each([
      ['la sesión vence', 'session', 'AUTHENTICATION_REQUIRED'],
      ['la cuenta queda restringida', 'account', 'ACCOUNT_RESTRICTED'],
    ] as const)(
      '%s durante purchaseOwned: el rechazo se lanza dentro de la transacción y no confirma la clave',
      async (_, check, code) => {
        const { d, service, runs } = setup();
        if (check === 'session')
          d.management.isOwnedActive.mockImplementation(
            async () => d.management.isOwnedActive.mock.calls.length < 3,
          );
        else
          d.accounts.authorize.mockImplementation(async () =>
            d.accounts.authorize.mock.calls.length < 3
              ? { ok: true, estado: 'ACTIVA' }
              : {
                  ok: false,
                  reason: 'ACCOUNT_RESTRICTED',
                  estado: 'SUSPENDIDA',
                },
          );

        expect(await service.purchase(player, input)).toEqual({
          kind: 'rejected',
          code,
        });
        expect(d.purchases.purchaseOwned).toHaveBeenCalledOnce();
        expect(d.idempotency.confirm).not.toHaveBeenCalled();
        // Thrown inside the transaction: the runner rolls back the effects.
        expect(runs[0].failed).toBe(true);
      },
    );

    it('un replay es recuperación histórica: no reautoriza la cuenta ni la aceptación', async () => {
      const { d, service } = setup();
      d.accounts.authorize.mockResolvedValue({
        ok: false,
        reason: 'ACCOUNT_RESTRICTED',
        estado: 'SUSPENDIDA',
      });
      d.acceptances.authorize.mockResolvedValue({
        ok: false,
        reason: 'ACCEPTANCE_REQUIRED',
      });
      d.idempotency.claim.mockResolvedValue({
        kind: 'REPLAY',
        codigoHttp: 201,
        respuesta: receiptView,
      });

      expect(await service.purchase(player, input)).toEqual({
        kind: 'purchased',
        receipt: receiptView,
        replayed: true,
      });
      expect(d.accounts.authorize).not.toHaveBeenCalled();
      expect(d.acceptances.authorize).not.toHaveBeenCalled();
      expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    });
  });

  it('una cuenta restringida no compra', async () => {
    const { d, service, runs } = setup();
    d.accounts.authorize.mockResolvedValue({
      ok: false,
      reason: 'ACCOUNT_RESTRICTED',
      estado: 'SUSPENDIDA',
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'ACCOUNT_RESTRICTED',
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
    expect(runs[0].failed).toBe(true);
  });

  it('una aceptación pendiente bloquea la compra', async () => {
    const { d, service } = setup();
    d.acceptances.authorize.mockResolvedValue({
      ok: false,
      reason: 'ACCEPTANCE_REQUIRED',
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'ACCEPTANCE_REQUIRED',
    });
    expect(d.purchases.purchaseOwned).not.toHaveBeenCalled();
  });

  it('sin documentos legales vigentes responde LEGAL_CONFIGURATION_MISSING', async () => {
    const { d, service } = setup();
    d.acceptances.authorize.mockResolvedValue({
      ok: false,
      reason: 'LEGAL_CONFIGURATION_MISSING',
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'LEGAL_CONFIGURATION_MISSING',
    });
  });

  it('una cuenta que ya no existe responde AUTHENTICATION_REQUIRED', async () => {
    const { d, service } = setup();
    d.accounts.authorize.mockResolvedValue({
      ok: false,
      reason: 'ACCOUNT_UNAVAILABLE',
    });

    expect(await service.purchase(player, input)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it.each(['INSUFFICIENT_GEMS', 'LIFE_CAP_EXCEEDED'] as const)(
    '%s revierte la transacción sin confirmar la clave',
    async (reason) => {
      const { d, service, runs } = setup();
      d.purchases.purchaseOwned.mockResolvedValue({
        kind: 'rejected',
        reason,
      });

      expect(await service.purchase(player, input)).toEqual({
        kind: 'rejected',
        code: reason,
      });
      expect(d.idempotency.confirm).not.toHaveBeenCalled();
      expect(runs[0].failed).toBe(true);
    },
  );

  it.each([
    { kind: 'unavailable' },
    { kind: 'receipt_conflict' },
    { kind: 'existing', receipt: storedReceipt },
  ])(
    'un resultado imposible tras validar la sesión ($kind) es un error del servidor',
    async (outcome) => {
      const { d, service, runs } = setup();
      d.purchases.purchaseOwned.mockResolvedValue(outcome);

      await expect(service.purchase(player, input)).rejects.toBeInstanceOf(
        PersistenceInvariantError,
      );
      expect(runs[0].failed).toBe(true);
    },
  );

  it('un fallo al confirmar la clave propaga el error para revertir la compra', async () => {
    const { d, service, runs } = setup();
    d.idempotency.confirm.mockRejectedValue(new Error('fallo de escritura'));

    await expect(service.purchase(player, input)).rejects.toThrow(
      'fallo de escritura',
    );
    expect(runs[0].failed).toBe(true);
  });
});

describe('LifeShopService.receipt', () => {
  it('devuelve el recibo histórico del titular', async () => {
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

  it('una sesión que ya no está activa responde AUTHENTICATION_REQUIRED', async () => {
    const { d, service } = setup();
    d.management.isOwnedActive.mockResolvedValue(false);

    expect(await service.receipt(player, receiptId)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.purchases.getOwned).not.toHaveBeenCalled();
  });
});
