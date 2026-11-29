import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { PlayerProfileService } from './player-profile.service.js';

const player: VerifiedPlayer = {
  accountId: 'acc',
  sessionId: 'ses',
  actor: { tipo: 'JUGADOR', actorId: 'acc' },
  identityConfirmedAt: null,
};
const at = new Date('2026-11-28T12:00:00Z');
const tx = {} as PoolClient;
const profile = {
  id: 'acc',
  nombre: 'Ana',
  apellidos: 'Pérez',
  fechaNacimiento: '2000-01-01',
  correo: 'a@example.test',
  avatarMediaId: null,
  situacionOperativa: 'HABILITADA' as const,
  creadaEn: new Date('2026-01-01T00:00:00Z'),
  version: 3n,
};

function setup() {
  const calls: string[] = [];
  const d = {
    runner: {
      read: vi.fn(async (work: (t: PoolClient) => Promise<unknown>) =>
        work(tx),
      ),
    },
    profiles: {
      getOwned: vi.fn(async () => {
        calls.push('profile');
        return profile as never;
      }),
    },
    states: {
      getOwned: vi.fn(async () => {
        calls.push('state');
        return {
          cuentaId: 'acc',
          evaluadaEn: at,
          sanciones: [],
          finalidadesRestringidas: [],
        };
      }),
    },
    management: {
      isOwnedActive: vi.fn(async () => {
        calls.push('active');
        return true;
      }),
    },
    clock: () => at,
  };
  return { d, calls, service: new PlayerProfileService(d as never) };
}

describe('PlayerProfileService.get', () => {
  it('lee sesión, perfil y estado en una misma lectura, con la cuenta de la sesión verificada', async () => {
    const { d, calls, service } = setup();
    const result = await service.get(player);
    expect(result).toMatchObject({
      kind: 'profile',
      profile: { id: 'acc', version: 3, estado: 'ACTIVA' },
    });
    expect(d.runner.read).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['active', 'profile', 'state']);
    expect(d.management.isOwnedActive).toHaveBeenCalledWith(
      tx,
      'acc',
      'ses',
      at,
    );
    expect(d.profiles.getOwned).toHaveBeenCalledWith(tx, 'acc');
    expect(d.states.getOwned).toHaveBeenCalledWith(tx, 'acc', at);
  });
  it('sesión inactiva o cuenta no habilitada: 401 sin leer el perfil', async () => {
    const { d, service } = setup();
    d.management.isOwnedActive.mockResolvedValue(false);
    expect(await service.get(player)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.profiles.getOwned).not.toHaveBeenCalled();
  });
  it('cuenta o estado ausentes: 401, nunca un perfil fabricado', async () => {
    const a = setup();
    a.d.profiles.getOwned.mockResolvedValue(null as never);
    expect(await a.service.get(player)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const b = setup();
    b.d.states.getOwned.mockResolvedValue(null as never);
    expect(await b.service.get(player)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });
  it('una sanción no impide consultar el perfil', async () => {
    const { d, service } = setup();
    d.states.getOwned.mockResolvedValue({
      cuentaId: 'acc',
      evaluadaEn: at,
      sanciones: [{ tipo: 'BLOQUEO', inicio: at, venceEn: null }],
      finalidadesRestringidas: [],
    } as never);
    expect(await service.get(player)).toMatchObject({
      kind: 'profile',
      profile: { estado: 'BLOQUEADA' },
    });
  });
});
