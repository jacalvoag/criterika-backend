import type { PoolClient } from 'pg';
import {
  parsePasswordRecoveryRequest,
  parsePasswordResetInput,
  PasswordRecoveryService,
} from './password-recovery.js';
import { RECOVERY_CODE_TTL_MS } from './password-recovery-limits.js';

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
  const valid = {
    correo: ' Persona@Example.INVALID ',
    codigo: '004217',
    nuevaContrasena: 'Nueva-segura-2026',
  };
  it('acepta el objeto cerrado y normaliza el correo', () => {
    expect(parsePasswordResetInput(valid)).toEqual({
      ok: true,
      value: {
        email: 'persona@example.invalid',
        code: '004217',
        newPassword: 'Nueva-segura-2026',
      },
    });
  });
  it.each([
    ['sin espacios sobrantes', ' 004217'],
    ['con espacio final', '004217 '],
    ['cinco dígitos', '00421'],
    ['siete dígitos', '0042170'],
    ['letras', '00421a'],
    ['dígitos no ASCII', '٠٠٤٢١٧'],
    ['con separador', '004-217'],
    ['número en lugar de texto', 4217],
    ['vacío', ''],
  ])('rechaza el código %s sin recortarlo', (_n, codigo) => {
    expect(parsePasswordResetInput({ ...valid, codigo }).ok).toBe(false);
  });
  it.each([
    { ...valid, correo: 'sin-arroba' },
    { ...valid, correo: 7 },
    { ...valid, nuevaContrasena: 'corta' },
    { ...valid, nuevaContrasena: 'sin-mayuscula-2026!' },
    { ...valid, nuevaContrasena: 'Nueva\0segura-2026' },
    { correo: valid.correo, codigo: valid.codigo },
    { ...valid, token: 'a'.repeat(65) },
    { ...valid, extra: 1 },
    null,
    [],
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
  const createRecoveryCode = vi.fn(
    async (
      _tx: PoolClient,
      input: { encryptedMail: (expiresAt: Date) => Uint8Array },
      clock: () => Date,
    ) => {
      // Like the repository: seal with the expiry derived from the live clock.
      input.encryptedMail(new Date(clock().getTime() + RECOVERY_CODE_TTL_MS));
      return true;
    },
  );
  const resetWithCode = vi.fn(
    async (
      _tx: PoolClient,
      _account: string,
      verifierFor: (id: string) => Uint8Array,
    ) => {
      verifierFor('cid');
      return { kind: result } as { kind: 'verified' | 'invalid' };
    },
  );
  let result: 'verified' | 'invalid' = 'verified';
  const protection = {
    generateRecoveryCode: vi.fn(() => '004217'),
    recoveryCodeVerifier: vi.fn(() => Buffer.alloc(32, 7)),
    protectMail: vi.fn(() => Buffer.from('sellado')),
  };
  const service = new PasswordRecoveryService({
    accounts: { findByNormalizedEmail } as never,
    recoveries: { createRecoveryCode, resetWithCode },
    protection,
  });
  return {
    service,
    findByNormalizedEmail,
    createRecoveryCode,
    resetWithCode,
    protection,
    setResult: (r: 'verified' | 'invalid') => {
      result = r;
    },
  };
}
const enabled = {
  id: 'acc',
  correoConfirmadoEn: at,
  situacionOperativa: 'HABILITADA',
};

describe('PasswordRecoveryService.request', () => {
  it('emite un código ligado a desafío y cuenta para una cuenta habilitada', async () => {
    const { service, createRecoveryCode, protection } = build(enabled);
    await service.request(tx, 'a@example.invalid', () => at);
    expect(createRecoveryCode).toHaveBeenCalledTimes(1);
    const [, input] = createRecoveryCode.mock.calls[0] as unknown as [
      unknown,
      { accountId: string; challengeId: string },
    ];
    expect(input.accountId).toBe('acc');
    expect(protection.recoveryCodeVerifier).toHaveBeenCalledWith(
      input.challengeId,
      'acc',
      '004217',
    );
    expect(protection.protectMail).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'RECOVERY_CODE',
        code: '004217',
        destinationEmail: 'a@example.invalid',
        expiresAt: new Date(at.getTime() + RECOVERY_CODE_TTL_MS),
      }),
    );
  });
  it('también atiende a un administrador cuando no hay jugador con ese correo', async () => {
    const { service, createRecoveryCode } = build(null, enabled);
    await service.request(tx, 'a@example.invalid', () => at);
    expect(createRecoveryCode).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['inexistente', null],
    ['correo sin confirmar', { ...enabled, correoConfirmadoEn: null }],
    [
      'cancelación en proceso',
      { ...enabled, situacionOperativa: 'CANCELACION_EN_PROCESO' },
    ],
  ])('%s: no emite nada y no falla', async (_n, account) => {
    const { service, createRecoveryCode } = build(account);
    await expect(
      service.request(tx, 'a@example.invalid', () => at),
    ).resolves.toBeUndefined();
    expect(createRecoveryCode).not.toHaveBeenCalled();
  });
});

describe('PasswordRecoveryService.reset', () => {
  it('delimita por el correo y verifica el código del desafío activo', async () => {
    const { service, resetWithCode, protection } = build(enabled);
    expect(
      await service.reset(
        tx,
        'a@example.invalid',
        '004217',
        '$argon2id$x',
        () => at,
      ),
    ).toBe(true);
    expect(resetWithCode).toHaveBeenCalledWith(
      tx,
      'acc',
      expect.any(Function),
      '$argon2id$x',
      expect.any(Function),
    );
    expect(protection.recoveryCodeVerifier).toHaveBeenCalledWith(
      'cid',
      'acc',
      '004217',
    );
  });
  it('un código incorrecto devuelve falso', async () => {
    const { service, setResult } = build(enabled);
    setResult('invalid');
    expect(
      await service.reset(
        tx,
        'a@example.invalid',
        '000000',
        '$argon2id$x',
        () => at,
      ),
    ).toBe(false);
  });
  it.each([
    ['inexistente', null],
    ['correo sin confirmar', { ...enabled, correoConfirmadoEn: null }],
    ['deshabilitada', { ...enabled, situacionOperativa: 'SUSPENDIDA' }],
  ])('%s: falla igual sin tocar la base', async (_n, account) => {
    const { service, resetWithCode } = build(account);
    expect(
      await service.reset(
        tx,
        'a@example.invalid',
        '004217',
        '$argon2id$x',
        () => at,
      ),
    ).toBe(false);
    expect(resetWithCode).not.toHaveBeenCalled();
  });
});
