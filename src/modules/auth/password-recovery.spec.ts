import type { PoolClient } from 'pg';
import {
  parsePasswordRecoveryRequest,
  parsePasswordResetInput,
  PasswordRecoveryService,
  RECOVERY_REISSUE_INTERVAL_MS,
} from './password-recovery.js';

const tx = {} as PoolClient;
const at = new Date('2026-11-28T12:00:00Z');

describe('parsePasswordRecoveryRequest', () => {
  it('normaliza el correo', () => {
    expect(
      parsePasswordRecoveryRequest({ correo: '  Persona@Example.INVALID ' }),
    ).toEqual({
      ok: true,
      email: 'persona@example.invalid',
    });
  });
  it.each([
    {},
    { correo: 1 },
    { correo: 'sin-arroba' },
    { correo: 'a@example.invalid', x: 1 },
    null,
    [],
  ])('rechaza %j', (body) => {
    expect(parsePasswordRecoveryRequest(body).ok).toBe(false);
  });
});

describe('parsePasswordResetInput', () => {
  const token = 'a'.repeat(65);
  it('acepta el objeto cerrado', () => {
    expect(
      parsePasswordResetInput({ token, nuevaContrasena: 'Nueva-segura-2026' }),
    ).toEqual({
      ok: true,
      value: { token, newPassword: 'Nueva-segura-2026' },
    });
  });
  it.each([
    { token: 'corto', nuevaContrasena: 'Nueva-segura-2026' },
    { token: 'a'.repeat(4097), nuevaContrasena: 'Nueva-segura-2026' },
    { token, nuevaContrasena: 'corta' },
    { token, nuevaContrasena: 'x'.repeat(129) },
    { token, nuevaContrasena: 'Nueva\0segura-2026' },
    { token },
    { token, nuevaContrasena: 'Nueva-segura-2026', extra: 1 },
  ])('rechaza %j', (body) => {
    expect(parsePasswordResetInput(body).ok).toBe(false);
  });
});

function build(
  account: Record<string, unknown> | null,
  adminAccount: Record<string, unknown> | null = null,
) {
  const findByNormalizedEmail = vi.fn(
    async (_t: PoolClient, _e: string, role: string) =>
      role === 'JUGADOR' ? account : adminAccount,
  );
  const createRecovery = vi.fn(async () => true);
  const reset = vi.fn(async () => true);
  const protection = {
    issueRecovery: vi.fn((id: string) => ({
      token: 'T'.repeat(65),
      verifier: Buffer.alloc(32, 7),
      id,
    })),
    parseRecoveryToken: vi.fn((token: unknown) =>
      token === 'valido'
        ? { challengeId: 'cid', verifier: Buffer.alloc(32, 8) }
        : null,
    ),
    protectMail: vi.fn(() => Buffer.from('sellado')),
  };
  const service = new PasswordRecoveryService({
    accounts: { findByNormalizedEmail } as never,
    recoveries: { createRecovery, reset },
    protection,
  });
  return { service, findByNormalizedEmail, createRecovery, reset, protection };
}
const enabled = {
  id: 'acc',
  correoConfirmadoEn: at,
  situacionOperativa: 'HABILITADA',
};

describe('PasswordRecoveryService.request', () => {
  it('emite un enlace para una cuenta habilitada con correo confirmado', async () => {
    const { service, createRecovery, protection } = build(enabled);
    await service.request(tx, 'a@example.invalid', at);
    expect(createRecovery).toHaveBeenCalledTimes(1);
    const [, input] = createRecovery.mock.calls[0] as unknown as [
      unknown,
      Record<string, unknown>,
    ];
    expect(input).toMatchObject({
      accountId: 'acc',
      notIssuedAfter: new Date(at.getTime() - RECOVERY_REISSUE_INTERVAL_MS),
    });
    expect(protection.protectMail).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'RECOVERY',
        destinationEmail: 'a@example.invalid',
        expiresAt: new Date(at.getTime() + 600_000),
      }),
    );
  });
  it('también atiende a un administrador cuando no hay jugador con ese correo', async () => {
    const { service, createRecovery } = build(null, enabled);
    await service.request(tx, 'a@example.invalid', at);
    expect(createRecovery).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['inexistente', null],
    ['correo sin confirmar', { ...enabled, correoConfirmadoEn: null }],
    [
      'cancelación en proceso',
      { ...enabled, situacionOperativa: 'CANCELACION_EN_PROCESO' },
    ],
  ])('%s: no emite nada y no falla', async (_n, account) => {
    const { service, createRecovery } = build(account);
    await expect(
      service.request(tx, 'a@example.invalid', at),
    ).resolves.toBeUndefined();
    expect(createRecovery).not.toHaveBeenCalled();
  });
});

describe('PasswordRecoveryService.reset', () => {
  it('interpreta el token y consume el enlace', async () => {
    const { service, reset } = build(null);
    expect(await service.reset(tx, 'valido', '$argon2id$x', at)).toBe(true);
    expect(reset).toHaveBeenCalledWith(
      tx,
      'cid',
      Buffer.alloc(32, 8),
      '$argon2id$x',
      expect.any(Function),
    );
  });
  it('un token malformado falla sin tocar la base', async () => {
    const { service, reset } = build(null);
    expect(await service.reset(tx, 'basura', '$argon2id$x', at)).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });
});
