import type { PoolClient } from 'pg';
import { AdminLoginService, parseAdminCodeInput } from './admin-login.js';

const tx = {} as PoolClient;
const at = new Date('2026-11-28T12:00:00Z');
const ID = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const account = {
  id: ACCOUNT,
  rol: 'ADMINISTRADOR',
  contrasenaHash: 'stored',
  nombre: 'Admin',
  correo: 'Admin1@example.invalid',
  fechaNacimiento: null,
  correoConfirmadoEn: at,
  situacionOperativa: 'HABILITADA',
};

describe('parseAdminCodeInput', () => {
  it.each([
    [{ codigo: '123456' }, true],
    [{ codigo: '12345' }, false],
    [{ codigo: '1234567' }, false],
    [{ codigo: '12345a' }, false],
    [{ codigo: 123456 }, false],
    [{ codigo: '123456', x: 1 }, false],
    [{}, false],
    [null, false],
  ])('%j -> %s', (body, ok) => {
    expect(parseAdminCodeInput(body).ok).toBe(ok);
  });
});

function build(
  over: {
    account?: unknown;
    password?: boolean;
    created?: boolean;
    resent?: boolean;
    consumed?: unknown;
    identity?: unknown;
    destination?: string | null;
  } = {},
) {
  const verify = vi.fn(async () => over.password ?? true);
  const hash = vi.fn(async () => 'decoy');
  const create = vi.fn(async () => over.created ?? true);
  const resend = vi.fn(async () => over.resent ?? true);
  const consume = vi.fn(
    async () => over.consumed ?? { kind: 'verified', accountId: ACCOUNT },
  );
  const issueForAdmin = vi.fn(async () => ({
    sessionId: 'sess',
    accessToken: 'A'.repeat(40),
    refreshToken: 'R'.repeat(43),
    tokenType: 'Bearer' as const,
    accessExpiresIn: 900,
    sessionExpiresAt: new Date(at.getTime() + 8 * 3600_000),
  }));
  const protectMail = vi.fn(() => Buffer.from('sellado'));
  const service = new AdminLoginService({
    runner: { read: (w: (t: PoolClient) => never) => w(tx) },
    accounts: {
      findByNormalizedEmail: vi.fn(async () =>
        over.account === undefined ? account : over.account,
      ),
    } as never,
    identities: {
      findEnabled: vi.fn(async () =>
        over.identity === undefined
          ? { id: ACCOUNT, nombre: 'Admin' }
          : over.identity,
      ),
    } as never,
    challenges: {
      create,
      resend,
      consume,
      findDestination: vi.fn(async () =>
        over.destination === undefined
          ? 'admin1@example.invalid'
          : over.destination,
      ),
    } as never,
    passwords: { verify, hash },
    protection: {
      generateAdminCode: () => '123456',
      adminCodeVerifier: vi.fn(() => Buffer.alloc(32, 5)),
      protectMail,
    },
    sessions: { issueForAdmin },
  });
  return {
    service,
    verify,
    hash,
    create,
    resend,
    consume,
    issueForAdmin,
    protectMail,
  };
}

describe('AdminLoginService.verifyCredentials', () => {
  it('devuelve la cuenta y el hash verificado', async () => {
    const { service } = build();
    expect(
      await service.verifyCredentials('admin1@example.invalid', 'x'.repeat(12)),
    ).toEqual({
      accountId: ACCOUNT,
      passwordHash: 'stored',
      email: 'Admin1@example.invalid',
    });
  });
  it.each([
    ['cuenta inexistente', { account: null }],
    ['contraseña incorrecta', { password: false }],
    [
      'correo sin confirmar',
      { account: { ...account, correoConfirmadoEn: null } },
    ],
    [
      'cuenta no habilitada',
      { account: { ...account, situacionOperativa: 'CANCELACION_EN_PROCESO' } },
    ],
  ])(
    '%s: mismo rechazo y siempre una verificación de contraseña',
    async (_n, over) => {
      const { service, verify } = build(over);
      expect(
        await service.verifyCredentials('a@example.invalid', 'x'.repeat(12)),
      ).toBeNull();
      expect(verify).toHaveBeenCalledTimes(1);
    },
  );
  it('una cuenta inexistente se verifica contra un hash señuelo', async () => {
    const { service, verify, hash } = build({ account: null });
    await service.verifyCredentials('a@example.invalid', 'x'.repeat(12));
    expect(hash).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith('x'.repeat(12), 'decoy');
  });
});

describe('AdminLoginService.createChallenge', () => {
  const creds = {
    accountId: ACCOUNT,
    passwordHash: 'stored',
    email: 'Admin1@example.invalid',
  };
  it('crea el desafío con el hash verificado y devuelve la vista del contrato', async () => {
    const { service, create, protectMail } = build();
    const r = await service.createChallenge(tx, creds, at);
    expect(r).toMatchObject({
      kind: 'success',
      value: { vigenciaSegundos: 600, maximoIntentos: 5 },
    });
    const value = (
      r as {
        value: { id: string; expiraEn: string; reenvioDisponibleEn: string };
      }
    ).value;
    expect(value.expiraEn).toBe('2026-11-28T12:10:00.000Z');
    expect(value.reenvioDisponibleEn).toBe('2026-11-28T12:01:00.000Z');
    expect(create).toHaveBeenCalledWith(
      tx,
      ACCOUNT,
      'stored',
      value.id,
      expect.anything(),
      expect.any(Function),
    );
    expect(protectMail).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'ADMIN_CODE',
        code: '123456',
        destinationEmail: 'Admin1@example.invalid',
        expiresAt: new Date('2026-11-28T12:10:00Z'),
      }),
    );
  });
  it('si el repositorio no lo crea (hash cambiado, cuenta no válida) es el rechazo genérico', async () => {
    expect(
      await build({ created: false }).service.createChallenge(tx, creds, at),
    ).toEqual({
      kind: 'rejected',
      code: 'INVALID_CREDENTIALS',
    });
  });
});

describe('AdminLoginService.resend', () => {
  it('desafío desconocido: no existe', async () => {
    expect(
      await build({ destination: null }).service.resend(tx, ID, at),
    ).toEqual({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
  });
  it('fuera de plazo, agotado o usado: conflicto', async () => {
    expect(await build({ resent: false }).service.resend(tx, ID, at)).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
  });
  it('reenvía al mismo destino con la misma identidad de desafío', async () => {
    const { service, protectMail } = build();
    const r = await service.resend(tx, ID, at);
    expect(r).toMatchObject({ kind: 'success', value: { id: ID } });
    expect(protectMail).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: ID,
        destinationEmail: 'admin1@example.invalid',
      }),
    );
  });
});

describe('AdminLoginService.verify', () => {
  it('con el código correcto emite la sesión y la identidad pública', async () => {
    const { service, issueForAdmin } = build();
    const r = await service.verify(tx, ID, '123456', at);
    expect(r).toMatchObject({
      kind: 'success',
      accountId: ACCOUNT,
      sessionId: 'sess',
      value: {
        administrador: { id: ACCOUNT, nombre: 'Admin', rol: 'ADMINISTRADOR' },
        tokenType: 'Bearer',
        accessExpiresIn: 900,
        refreshToken: 'R'.repeat(43),
      },
    });
    expect(issueForAdmin).toHaveBeenCalledWith(tx, ACCOUNT, at);
  });
  it('código inválido, vencido o usado: CODE_INVALID sin crear sesión', async () => {
    const { service, issueForAdmin } = build({ consumed: { kind: 'invalid' } });
    expect(await service.verify(tx, ID, '123456', at)).toEqual({
      kind: 'rejected',
      code: 'CODE_INVALID',
    });
    expect(issueForAdmin).not.toHaveBeenCalled();
  });
  it('si la cuenta dejó de estar habilitada no crea sesión', async () => {
    const { service, issueForAdmin } = build({ identity: null });
    expect(await service.verify(tx, ID, '123456', at)).toEqual({
      kind: 'rejected',
      code: 'CODE_INVALID',
    });
    expect(issueForAdmin).not.toHaveBeenCalled();
  });
});
