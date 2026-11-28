import type { PoolClient } from 'pg';
import {
  decideAccountAccess,
  resolveAccountStatus,
  type AccountAccessFacts,
  type PlayerOperation,
} from './player-account-access.js';
import { PlayerAccountAccessService } from './player-account-access.service.js';

const clean: AccountAccessFacts = {
  situacionOperativa: 'HABILITADA',
  sanciones: [],
  finalidadesRestringidas: [],
};
const cancelling = { situacionOperativa: 'CANCELACION_EN_PROCESO' as const };
const blocked = { sanciones: [{ tipo: 'BLOQUEO' as const }] };
const suspended = { sanciones: [{ tipo: 'TEMPORAL' as const }] };
const restricted = { finalidadesRestringidas: ['ANALITICA_EDUCATIVA'] };
const estado = (facts: Partial<AccountAccessFacts>) =>
  resolveAccountStatus({ ...clean, ...facts }).estado;
const operations: PlayerOperation[] = [
  'NEW_ATTEMPT',
  'ONGOING_ATTEMPT',
  'PURCHASE',
];

describe('resolveAccountStatus', () => {
  it('ACTIVA sin cancelación, sanciones ni restricciones', () => {
    expect(resolveAccountStatus(clean)).toEqual({
      estado: 'ACTIVA',
      restricciones: [],
    });
  });

  it('RESTRINGIDA con motivo PRIVACIDAD ante una finalidad restringida', () => {
    expect(resolveAccountStatus({ ...clean, ...restricted })).toEqual({
      estado: 'RESTRINGIDA',
      restricciones: ['PRIVACIDAD'],
    });
  });

  it('SUSPENDIDA prevalece sobre RESTRINGIDA', () => {
    expect(estado({ ...suspended, ...restricted })).toBe('SUSPENDIDA');
  });

  it('BLOQUEADA prevalece sobre SUSPENDIDA y RESTRINGIDA', () => {
    expect(
      estado({
        sanciones: [{ tipo: 'TEMPORAL' }, { tipo: 'BLOQUEO' }],
        ...restricted,
      }),
    ).toBe('BLOQUEADA');
  });

  it('CANCELACION_EN_PROCESO prevalece sobre todos los demás estados', () => {
    expect(
      estado({
        ...cancelling,
        sanciones: [{ tipo: 'BLOQUEO' }, { tipo: 'TEMPORAL' }],
        ...restricted,
      }),
    ).toBe('CANCELACION_EN_PROCESO');
  });

  it('conserva el motivo de privacidad aunque prevalezca otro estado', () => {
    expect(
      resolveAccountStatus({ ...clean, ...blocked, ...restricted })
        .restricciones,
    ).toEqual(['PRIVACIDAD']);
  });
});

describe('decideAccountAccess', () => {
  it('ACTIVA permite intentos nuevos, intentos iniciados y compras', () => {
    for (const operation of operations)
      expect(
        decideAccountAccess(resolveAccountStatus(clean), operation),
      ).toEqual({ ok: true, estado: 'ACTIVA' });
  });

  it.each([
    ['CANCELACION_EN_PROCESO', cancelling],
    ['BLOQUEADA', blocked],
    ['SUSPENDIDA', suspended],
    ['RESTRINGIDA', restricted],
  ] as const)(
    '%s responde ACCOUNT_RESTRICTED en toda operación',
    (name, facts) => {
      for (const operation of operations)
        expect(
          decideAccountAccess(
            resolveAccountStatus({ ...clean, ...facts }),
            operation,
          ),
        ).toEqual({ ok: false, reason: 'ACCOUNT_RESTRICTED', estado: name });
    },
  );
});

describe('PlayerAccountAccessService', () => {
  const tx = {} as PoolClient;
  const at = new Date('2026-11-28T12:00:00Z');
  const playerId = '11111111-1111-4111-8111-111111111111';
  const service = (
    profile: {
      situacionOperativa: AccountAccessFacts['situacionOperativa'];
    } | null,
    state: Partial<AccountAccessFacts> | null,
  ) => {
    const profiles = { getOwned: vi.fn().mockResolvedValue(profile) };
    const states = {
      getOwned: vi.fn().mockResolvedValue(
        state && {
          cuentaId: playerId,
          evaluadaEn: at,
          sanciones: [],
          finalidadesRestringidas: [],
          ...state,
        },
      ),
    };
    return {
      profiles,
      states,
      access: new PlayerAccountAccessService(profiles, states),
    };
  };

  it('combina perfil y efectos vigentes con la misma conexión e instante', async () => {
    const { access, profiles, states } = service(
      { situacionOperativa: 'HABILITADA' },
      suspended,
    );
    expect(await access.authorize(tx, playerId, 'PURCHASE', at)).toEqual({
      ok: false,
      reason: 'ACCOUNT_RESTRICTED',
      estado: 'SUSPENDIDA',
    });
    expect(profiles.getOwned).toHaveBeenCalledWith(tx, playerId);
    expect(states.getOwned).toHaveBeenCalledWith(tx, playerId, at);
  });

  it('usa la situación operativa del perfil para la cancelación', async () => {
    const { access } = service(cancelling, {});
    expect(await access.status(tx, playerId, at)).toEqual({
      estado: 'CANCELACION_EN_PROCESO',
      restricciones: [],
    });
  });

  it('falla cerrado si la cuenta no existe o no es de jugador', async () => {
    expect(
      await service(null, {}).access.authorize(tx, playerId, 'NEW_ATTEMPT', at),
    ).toEqual({ ok: false, reason: 'ACCOUNT_UNAVAILABLE' });
    expect(
      await service(
        { situacionOperativa: 'HABILITADA' },
        null,
      ).access.authorize(tx, playerId, 'NEW_ATTEMPT', at),
    ).toEqual({ ok: false, reason: 'ACCOUNT_UNAVAILABLE' });
  });
});
