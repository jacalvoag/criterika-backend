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

describe('PlayerProfileService.update', () => {
  const KEY = '3f6c1b2a-9d4e-4a7b-8c1d-2e3f4a5b6c7d';
  const input = {
    changes: { nombre: 'Ana María' },
    expectedVersion: 3n,
    key: KEY,
    requestId: 'req-1',
  };
  const updatedProfile = { ...profile, nombre: 'Ana María', version: 4n };
  const stored = {
    id: 'acc',
    nombre: 'Ana',
    apellidos: 'Pérez',
    fechaNacimiento: '2000-01-01',
    correo: 'a@example.test',
    avatarMediaId: null,
    estado: 'ACTIVA',
    suspensionHasta: null,
    creadaEn: '2026-01-01T00:00:00.000Z',
    version: 4,
  };

  function setupUpdate(claim: unknown = { kind: 'NEW', id: 'claim-1' }) {
    const calls: string[] = [];
    const run = vi.fn(
      async (_ctx: unknown, work: (t: PoolClient) => Promise<unknown>) =>
        work(tx),
    );
    const d = {
      runner: { read: vi.fn(), run },
      profiles: {
        getOwned: vi.fn(),
        updateOwned: vi.fn(async () => {
          calls.push('update');
          return { kind: 'updated', profile: updatedProfile };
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
        lockOwned: vi.fn(async () => {
          calls.push('lock');
        }),
        isOwnedActive: vi.fn(async () => {
          calls.push('active');
          return true;
        }),
      },
      idempotency: {
        claim: vi.fn(async () => {
          calls.push('claim');
          return claim;
        }),
        confirm: vi.fn(async () => {
          calls.push('confirm');
        }),
      },
      clock: () => at,
    };
    return { d, calls, service: new PlayerProfileService(d as never) };
  }

  it('bloquea cuenta y sesión, reclama la clave, revalida, actualiza y confirma en una transacción', async () => {
    const { d, calls, service } = setupUpdate();
    const result = await service.update(player, input);
    expect(calls).toEqual([
      'lock',
      'claim',
      'active',
      'update',
      'state',
      'confirm',
    ]);
    expect(result).toMatchObject({
      kind: 'updated',
      replayed: false,
      profile: { nombre: 'Ana María', version: 4 },
    });
    expect(d.runner.run).toHaveBeenCalledTimes(1);
    expect(d.runner.run).toHaveBeenCalledWith(
      { requestId: 'req-1', tipo: 'JUGADOR', actorId: 'acc' },
      expect.any(Function),
    );
    expect(d.management.lockOwned).toHaveBeenCalledWith(tx, 'acc', ['ses']);
    expect(d.profiles.updateOwned).toHaveBeenCalledWith(
      tx,
      'acc',
      3n,
      input.changes,
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      tx,
      'claim-1',
      200,
      result.kind === 'updated' ? result.profile : null,
    );
  });

  it('la huella incluye lo enviado y la versión esperada; el reloj va al almacén', async () => {
    const { d, service } = setupUpdate();
    await service.update(player, input);
    expect(d.idempotency.claim).toHaveBeenCalledWith(
      tx,
      {
        cuentaId: 'acc',
        sesionId: 'ses',
        metodo: 'PATCH',
        ruta: '/api/v1/me',
        clave: KEY,
      },
      { changes: { nombre: 'Ana María' }, ifMatch: '3' },
      at,
      expect.any(Function),
    );
  });

  it('un replay devuelve el cuerpo guardado con su versión original, sin tocar la cuenta', async () => {
    const { d, service } = setupUpdate({
      kind: 'REPLAY',
      codigoHttp: 200,
      respuesta: stored,
    });
    d.profiles.updateOwned.mockResolvedValue({
      kind: 'version_conflict',
    } as never);
    const result = await service.update(player, input);
    expect(result).toEqual({
      kind: 'updated',
      profile: stored,
      replayed: true,
    });
    expect(d.profiles.updateOwned).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ])('clave %s: %s sin segundo efecto', async (kind, code) => {
    const { d, service } = setupUpdate({ kind });
    expect(await service.update(player, input)).toEqual({
      kind: 'rejected',
      code,
    });
    expect(d.profiles.updateOwned).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['NEW', { kind: 'NEW', id: 'c' }],
    ['REPLAY', { kind: 'REPLAY', codigoHttp: 200, respuesta: stored }],
    ['MISMATCH', { kind: 'MISMATCH' }],
    ['IN_PROGRESS', { kind: 'IN_PROGRESS' }],
    ['EXPIRED', { kind: 'EXPIRED' }],
  ])(
    'sesión inactiva tras las esperas, con claim %s: AUTHENTICATION_REQUIRED y nada se ejecuta',
    async (_kind, claim) => {
      const { d, calls, service } = setupUpdate(claim);
      d.management.isOwnedActive.mockImplementation(async () => {
        calls.push('active');
        return false;
      });
      expect(await service.update(player, input)).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      expect(calls).toEqual(['lock', 'claim', 'active']);
      expect(d.profiles.updateOwned).not.toHaveBeenCalled();
    },
  );

  it('la comprobación de la sesión usa un reloj posterior a la espera del almacén', async () => {
    const order: string[] = [];
    const { d, service } = setupUpdate();
    let ticks = 0;
    (d as { clock: () => Date }).clock = () => {
      order.push('clock');
      return new Date(at.getTime() + ticks++);
    };
    d.idempotency.claim.mockImplementation(async () => {
      order.push('claim');
      return { kind: 'NEW', id: 'c' } as never;
    });
    d.management.isOwnedActive.mockImplementation(async () => {
      order.push('active');
      return true;
    });
    await service.update(player, input);
    expect(order.slice(0, 4)).toEqual(['clock', 'claim', 'clock', 'active']);
  });

  it('versión antigua: VERSION_CONFLICT, sin confirmar la clave (la transacción se revierte)', async () => {
    const { d, service } = setupUpdate();
    d.profiles.updateOwned.mockResolvedValue({
      kind: 'version_conflict',
    } as never);
    expect(await service.update(player, input)).toEqual({
      kind: 'rejected',
      code: 'VERSION_CONFLICT',
    });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it('una versión que la API nunca mostró no consulta ni modifica la cuenta', async () => {
    const { d, service } = setupUpdate();
    expect(
      await service.update(player, {
        ...input,
        expectedVersion: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      }),
    ).toEqual({ kind: 'rejected', code: 'VERSION_CONFLICT' });
    expect(d.profiles.updateOwned).not.toHaveBeenCalled();
  });

  it('cuenta ausente: AUTHENTICATION_REQUIRED; estado ausente: falla interna sin confirmar', async () => {
    const a = setupUpdate();
    a.d.profiles.updateOwned.mockResolvedValue({ kind: 'not_found' } as never);
    expect(await a.service.update(player, input)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const b = setupUpdate();
    b.d.states.getOwned.mockResolvedValue(null as never);
    await expect(b.service.update(player, input)).rejects.toThrow();
    expect(b.d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it('un error de persistencia se propaga y no se convierte en rechazo', async () => {
    const { d, service } = setupUpdate();
    d.profiles.updateOwned.mockRejectedValue(new Error('base caída'));
    await expect(service.update(player, input)).rejects.toThrow('base caída');
  });
});
