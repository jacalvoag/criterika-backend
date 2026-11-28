import type { PoolClient } from 'pg';
import type { Mock } from 'vitest';
import {
  PlayerLoginService,
  parsePlayerLoginInput,
  type PlayerLoginDependencies,
} from './player-login.js';

type Mocks = {
  [K in keyof PlayerLoginDependencies]: Record<
    keyof PlayerLoginDependencies[K],
    Mock
  >;
};
const tx = {} as PoolClient;
const at = new Date('2026-11-28T20:00:00.000Z');
const ID = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';
const account = {
  id: ID,
  rol: 'JUGADOR' as const,
  contrasenaHash: 'hash',
  nombre: 'Ana',
  correo: 'ana@example.test',
  fechaNacimiento: '2000-01-01',
  correoConfirmadoEn: new Date('2026-01-01T00:00:00Z'),
  situacionOperativa: 'HABILITADA' as const,
};
const profile = {
  id: ID,
  nombre: 'Ana',
  apellidos: 'Pérez',
  fechaNacimiento: '2000-01-01',
  correo: 'ana@example.test',
  avatarMediaId: null,
  situacionOperativa: 'HABILITADA' as const,
  creadaEn: new Date('2026-01-01T00:00:00Z'),
  version: 3n,
};

function build(over: Partial<PlayerLoginDependencies> = {}) {
  const deps = {
    accounts: { findByNormalizedEmail: vi.fn().mockResolvedValue(account) },
    passwords: {
      verify: vi.fn().mockResolvedValue(true),
      hash: vi.fn().mockResolvedValue('decoy-hash'),
    },
    profiles: { getOwned: vi.fn().mockResolvedValue(profile) },
    states: {
      getOwned: vi.fn().mockResolvedValue({
        cuentaId: ID,
        evaluadaEn: at,
        sanciones: [],
        finalidadesRestringidas: [],
      }),
    },
    acceptances: {
      pending: vi.fn().mockResolvedValue({ ok: true, pending: false }),
    },
    sessions: {
      issueForNewPlayer: vi.fn().mockResolvedValue({
        sessionId: SID,
        accessToken: 'a'.repeat(40),
        refreshToken: 'r'.repeat(43),
        tokenType: 'Bearer',
        accessExpiresIn: 900,
        sessionExpiresAt: new Date('2026-12-28T20:00:00.000Z'),
      }),
    },
    ...over,
  } as unknown as Mocks;
  return {
    deps,
    service: new PlayerLoginService(deps as unknown as PlayerLoginDependencies),
  };
}
const input = { email: 'ana@example.test', password: 'Ejemplo-seguro-2026' };

describe('parsePlayerLoginInput', () => {
  it('normaliza el correo y conserva la contraseña sin recortarla', () => {
    expect(
      parsePlayerLoginInput({
        correo: '  Ana@Example.test ',
        contrasena: ' con espacios 12 ',
      }),
    ).toEqual({
      ok: true,
      value: { email: 'ana@example.test', password: ' con espacios 12 ' },
    });
  });
  it.each([
    null,
    [],
    {},
    { correo: 'a@b.co' },
    { correo: 'a@b.co', contrasena: 'x'.repeat(11) },
    { correo: 'a@b.co', contrasena: 'x'.repeat(129) },
    { correo: 'sin-arroba', contrasena: 'x'.repeat(12) },
    { correo: 'a@b.co', contrasena: 'x'.repeat(12), extra: 1 },
    { correo: 5, contrasena: 'x'.repeat(12) },
    { correo: 'a@b.co', contrasena: 'x'.repeat(11) + '\0' },
  ])('rechaza %j', (body) => {
    expect(parsePlayerLoginInput(body)).toEqual({ ok: false });
  });
  it('cuenta puntos de código, no unidades UTF-16', () => {
    expect(
      parsePlayerLoginInput({ correo: 'a@b.co', contrasena: '😀'.repeat(12) })
        .ok,
    ).toBe(true);
  });
});

describe('PlayerLoginService: credencial vigente al emitir sesión', () => {
  it('emite con el reloj posterior a la espera por el bloqueo', async () => {
    const { deps, service } = build();
    const afterLock = new Date(at.getTime() + 60_000);
    await service.login(tx, input, at, () => afterLock);
    expect(deps.accounts.findByNormalizedEmail).toHaveBeenLastCalledWith(
      tx,
      input.email,
      'JUGADOR',
      true,
    );
    expect(deps.states.getOwned).toHaveBeenCalledWith(tx, ID, afterLock);
    expect(deps.sessions.issueForNewPlayer).toHaveBeenCalledWith(
      tx,
      ID,
      afterLock,
    );
  });
  it.each([
    ['contraseña modificada', { ...account, contrasenaHash: 'new-hash' }],
    ['correo sin confirmar', { ...account, correoConfirmadoEn: null }],
    ['cuenta ya no disponible', null],
    ['cuenta distinta', { ...account, id: SID }],
  ])('rechaza %s después de verificar Argon2', async (_name, locked) => {
    const { deps, service } = build();
    deps.accounts.findByNormalizedEmail
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce(locked);
    expect(await service.login(tx, input, at)).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    expect(deps.passwords.verify).toHaveBeenCalledTimes(1);
    expect(deps.sessions.issueForNewPlayer).not.toHaveBeenCalled();
  });
});

describe('PlayerLoginService', () => {
  it('emite la sesión con el perfil y sin exponer el hash', async () => {
    const { deps, service } = build();
    const r = await service.login(tx, input, at);
    expect(r).toMatchObject({ kind: 'success', accountId: ID, sessionId: SID });
    if (r.kind !== 'success') throw new Error();
    expect(r.value).toMatchObject({
      tokenType: 'Bearer',
      accessExpiresIn: 900,
      sessionExpiresAt: '2026-12-28T20:00:00.000Z',
      requiereNuevaAceptacion: false,
      usuario: { id: ID, estado: 'ACTIVA', suspensionHasta: null, version: 3 },
    });
    expect(JSON.stringify(r.value)).not.toContain('hash');
    expect(deps.accounts.findByNormalizedEmail).toHaveBeenCalledWith(
      tx,
      'ana@example.test',
      'JUGADOR',
    );
  });

  it('rechaza igual al usuario desconocido y verifica contra el señuelo', async () => {
    const { deps, service } = build({
      accounts: { findByNormalizedEmail: vi.fn().mockResolvedValue(null) },
    } as never);
    expect(await service.login(tx, input, at)).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    expect(deps.passwords.verify).toHaveBeenCalledWith(
      input.password,
      'decoy-hash',
    );
    expect(deps.sessions.issueForNewPlayer).not.toHaveBeenCalled();
  });

  it('rechaza la contraseña incorrecta sin consultar perfil ni emitir sesión', async () => {
    const { deps, service } = build();
    deps.passwords.verify.mockResolvedValue(false);
    expect(await service.login(tx, input, at)).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
    expect(deps.profiles.getOwned).not.toHaveBeenCalled();
    expect(deps.sessions.issueForNewPlayer).not.toHaveBeenCalled();
  });

  it('rechaza el correo sin confirmar con la misma respuesta', async () => {
    const { deps, service } = build();
    deps.accounts.findByNormalizedEmail.mockResolvedValue({
      ...account,
      correoConfirmadoEn: null,
    });
    expect(await service.login(tx, input, at)).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
  });

  it('calcula el señuelo una sola vez', async () => {
    const { deps, service } = build();
    deps.accounts.findByNormalizedEmail.mockResolvedValue(null);
    await service.login(tx, input, at);
    await service.login(tx, input, at);
    expect(deps.passwords.hash).toHaveBeenCalledTimes(1);
  });

  it('permite sesión restringida con suspensión y devuelve su fin', async () => {
    const { deps, service } = build();
    deps.states.getOwned.mockResolvedValue({
      cuentaId: ID,
      evaluadaEn: at,
      sanciones: [
        {
          tipo: 'TEMPORAL',
          inicio: at,
          venceEn: new Date('2026-12-01T00:00:00Z'),
        },
        {
          tipo: 'TEMPORAL',
          inicio: at,
          venceEn: new Date('2026-12-05T00:00:00Z'),
        },
      ],
      finalidadesRestringidas: [],
    });
    const r = await service.login(tx, input, at);
    if (r.kind !== 'success') throw new Error();
    expect(r.value).toMatchObject({
      usuario: {
        estado: 'SUSPENDIDA',
        suspensionHasta: '2026-12-05T00:00:00.000Z',
      },
    });
  });

  it('un bloqueo prevalece y no informa fecha de suspensión', async () => {
    const { deps, service } = build();
    deps.states.getOwned.mockResolvedValue({
      cuentaId: ID,
      evaluadaEn: at,
      sanciones: [
        { tipo: 'BLOQUEO', inicio: at, venceEn: null },
        {
          tipo: 'TEMPORAL',
          inicio: at,
          venceEn: new Date('2026-12-05T00:00:00Z'),
        },
      ],
      finalidadesRestringidas: [],
    });
    const r = await service.login(tx, input, at);
    if (r.kind !== 'success') throw new Error();
    expect(r.value).toMatchObject({
      usuario: { estado: 'BLOQUEADA', suspensionHasta: null },
    });
  });

  it('permite la sesión con cancelación en proceso y con aceptación pendiente', async () => {
    const { deps, service } = build();
    deps.profiles.getOwned.mockResolvedValue({
      ...profile,
      situacionOperativa: 'CANCELACION_EN_PROCESO',
    });
    deps.acceptances.pending.mockResolvedValue({ ok: true, pending: true });
    const r = await service.login(tx, input, at);
    if (r.kind !== 'success') throw new Error();
    expect(r.value).toMatchObject({
      requiereNuevaAceptacion: true,
      usuario: { estado: 'CANCELACION_EN_PROCESO' },
    });
  });

  it('sin documentos vigentes no emite sesión', async () => {
    const { deps, service } = build();
    deps.acceptances.pending.mockResolvedValue({
      ok: false,
      reason: 'LEGAL_CONFIGURATION_MISSING',
    });
    expect(await service.login(tx, input, at)).toEqual({
      kind: 'rejected',
      code: 'LEGAL_CONFIGURATION_MISSING',
    });
    expect(deps.sessions.issueForNewPlayer).not.toHaveBeenCalled();
  });

  it('una versión de cuenta inválida falla en lugar de emitir sesión', async () => {
    const { deps, service } = build();
    deps.profiles.getOwned.mockResolvedValue({ ...profile, version: 0n });
    await expect(service.login(tx, input, at)).rejects.toThrow(RangeError);
    expect(deps.sessions.issueForNewPlayer).not.toHaveBeenCalled();
  });
});
