import type { Pool, PoolClient } from 'pg';
import {
  composeSecurityMail,
  SecurityMailWorker,
} from './security-mail-worker.js';
import { SecurityMailProtection } from './security-mail-protection.js';

const ID = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const exp = new Date('2026-11-28T12:10:00Z');
const protection = new SecurityMailProtection(
  Buffer.alloc(32, 1),
  Buffer.alloc(32, 2),
);

describe('composeSecurityMail de la rectificación de correo', () => {
  it('explica que el correo actual no cambia hasta confirmar y contiene el token', () => {
    const token = `${'a'.repeat(8)}-0000-0000-0000-000000000000.${'B'.repeat(43)}`;
    const m = composeSecurityMail({
      kind: 'EMAIL_RECTIFICATION',
      challengeId: 'a'.repeat(8) + '-0000-0000-0000-000000000000',
      destinationEmail: 'nuevo@example.invalid',
      token,
      expiresAt: new Date('2026-11-28T12:10:00Z'),
    });
    expect(m.subject).toContain('nuevo correo');
    expect(m.text).toContain(token);
    expect(m.text).toContain('correo actual no cambia');
  });
});

describe('composeSecurityMail', () => {
  it('recuperación: código legible de seis dígitos, vigencia y sin enlace', () => {
    const m = composeSecurityMail({
      kind: 'RECOVERY_CODE',
      challengeId: ID,
      destinationEmail: 'a@example.invalid',
      code: '004217',
      expiresAt: exp,
    });
    expect(m.text).toContain('004217');
    expect(m.text).toContain('10 minutos');
    expect(m.text).not.toContain('http');
  });
  it('canal de privacidad: código de seis dígitos, sin enlace ni sesión de juego', () => {
    const m = composeSecurityMail({
      kind: 'PRIVACY_INTAKE_CODE',
      challengeId: ID,
      destinationEmail: 'a@example.invalid',
      code: '000042',
      expiresAt: exp,
    });
    expect(m.subject).toContain('privacidad');
    expect(m.text).toContain('000042');
    expect(m.text).toContain('10 minutos');
    expect(m.text).not.toContain('http');
  });
  it('código administrativo', () => {
    const m = composeSecurityMail({
      kind: 'ADMIN_CODE',
      challengeId: ID,
      destinationEmail: 'a@example.invalid',
      code: '123456',
      expiresAt: exp,
    });
    expect(m.subject).toContain('administrativo');
    expect(m.text).toContain('123456');
  });
});

function build(row: Record<string, unknown> | null, sealed: Uint8Array | null) {
  const query = vi.fn(async (sql: string) =>
    /pg_try_advisory_lock/.test(sql)
      ? { rows: [{ locked: true }] }
      : { rows: [] },
  );
  const client = { query, release: vi.fn() } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  const repository = {
    candidates: vi.fn(async () => [{ id: ID, lockKey: 'acc' }]),
    load: vi.fn(async () =>
      row && (sealed || row.finalidad === 'RECTIFICACION_CORREO')
        ? { ...row, mensaje_envio_cifrado: sealed }
        : null,
    ),
    arm: vi.fn(async (_c: unknown, _id: string, _v: Buffer, at: Date) =>
      new Date(at.getTime() + 600_000),
    ),
    sent: vi.fn(),
    failed: vi.fn(),
  };
  const send = vi.fn();
  const worker = new SecurityMailWorker(pool, repository as never, protection, {
    send,
  });
  return { worker, repository, send };
}
const goodRow = {
  id: ID,
  finalidad: 'RECUPERACION',
  correo_destino: 'a@example.invalid',
  expira_en: exp,
};
const sealRecovery = () =>
  protection.protectMail({
    kind: 'RECOVERY_CODE',
    challengeId: ID,
    destinationEmail: 'a@example.invalid',
    code: '004217',
    expiresAt: exp,
  });

describe('SecurityMailWorker', () => {
  it('envía una vez y marca enviado', async () => {
    const { worker, repository, send } = build(goodRow, sealRecovery());
    expect(await worker.drain(20)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      to: 'a@example.invalid',
      idempotencyKey: ID,
      retry: false,
    });
    expect(repository.sent).toHaveBeenCalledTimes(1);
  });
  it('un fallo de SMTP deja el mensaje para reintento', async () => {
    const { worker, repository, send } = build(goodRow, sealRecovery());
    send.mockRejectedValue(new Error('smtp'));
    expect(await worker.drain(20)).toEqual({ sent: 0, failed: 1, skipped: 0 });
    expect(repository.failed).toHaveBeenCalledTimes(1);
    expect(repository.sent).not.toHaveBeenCalled();
  });
  it('un mensaje no recuperable o de otra finalidad se marca fallido sin enviar ni detener el ciclo', async () => {
    const wrongPurpose = build(
      { ...goodRow, finalidad: 'LOGIN_ADMIN' },
      sealRecovery(),
    );
    expect(await wrongPurpose.worker.drain(20)).toMatchObject({
      failed: 1,
      sent: 0,
    });
    expect(wrongPurpose.send).not.toHaveBeenCalled();
    const corrupt = build(goodRow, Buffer.alloc(40));
    expect(await corrupt.worker.drain(20)).toMatchObject({
      failed: 1,
      sent: 0,
    });
    const wrongEmail = build(
      { ...goodRow, correo_destino: 'otro@example.invalid' },
      sealRecovery(),
    );
    expect(await wrongEmail.worker.drain(20)).toMatchObject({ failed: 1 });
  });
  it('envía el código del canal de privacidad sellado al crear el desafío', async () => {
    const { worker, send } = build(
      { ...goodRow, finalidad: 'ENTRADA_ARCO' },
      protection.protectMail({
        kind: 'PRIVACY_INTAKE_CODE',
        challengeId: ID,
        destinationEmail: 'a@example.invalid',
        code: '000042',
        expiresAt: exp,
      }),
    );
    expect(await worker.drain(20)).toMatchObject({ sent: 1 });
    expect(send.mock.calls[0][0].text).toContain('000042');
  });
  it('un mensaje vencido o ya usado se omite', async () => {
    const { worker, send } = build(null, null);
    expect(await worker.drain(20)).toEqual({ sent: 0, failed: 0, skipped: 1 });
    expect(send).not.toHaveBeenCalled();
  });
});
