import { randomUUID } from 'node:crypto';
import { RegistrationUnitOfWork } from '../../src/infrastructure/registration/registration-unit-of-work.js';
import { RegistrationTransactionLocks } from '../../src/infrastructure/registration/registration-transaction-locks.js';
import { SecurityMailProtection } from '../../src/infrastructure/registration/security-mail-protection.js';
import { PostgresPlayerSessionRepository } from '../../src/modules/security/repositories/registration-session.repository.js';
import { PrivacyIntakeService } from '../../src/modules/privacy/privacy-intake.js';
import { PostgresPrivacyIntakeRepository } from '../../src/modules/privacy/repositories/privacy-intake.repository.js';
import { authHarness } from './helpers/auth-harness.js';
import { waitForBlockedBy } from './helpers/observed-blocker.js';

const h = authHarness();
const protection = new SecurityMailProtection(
  Buffer.alloc(32, 31),
  Buffer.alloc(32, 32),
);
let now = new Date('2026-11-30T12:00:00Z');
const clock = () => now;
const unitOfWork = new RegistrationUnitOfWork(
  h.runner,
  h.idempotency,
  new PostgresPlayerSessionRepository(),
  new RegistrationTransactionLocks({} as never, {} as never),
);
const service = new PrivacyIntakeService({
  runner: h.runner,
  unitOfWork,
  idempotency: h.idempotency,
  protection,
  intake: new PostgresPrivacyIntakeRepository(),
  clock,
});
const EMAIL = 'persona@example.invalid';

/** Reads the code from the sealed mail, as the worker would; never printed. */
async function codeOf(challengeId: string): Promise<string> {
  const { rows } = await h.operator.query<{ mensaje_envio_cifrado: Buffer }>(
    'SELECT mensaje_envio_cifrado FROM criterika.desafios_verificacion WHERE id=$1',
    [challengeId],
  );
  const payload = protection.recoverMail(
    challengeId,
    rows[0].mensaje_envio_cifrado,
  );
  return (payload as { code: string }).code;
}
const wrong = (code: string) =>
  String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const rows = async () =>
  (
    await h.operator.query(
      `SELECT id,clase,finalidad,cuenta_id,correo_destino,verificador_hash,intentos_fallidos,usado_en,expira_en,
        reenvio_disponible_en,desafio_padre_id,mensaje_envio_cifrado IS NOT NULL AS sellado
       FROM criterika.desafios_verificacion ORDER BY creado_en,id`,
    )
  ).rows;
const start = (email = EMAIL, key = randomUUID()) =>
  service.start({ correo: email }, key, randomUUID());

beforeAll(() => h.prepare());
beforeEach(async () => {
  now = new Date('2026-11-30T12:00:00Z');
  await h.reset();
});
afterAll(() => h.close());

describe('canal externo de privacidad: desafío de correo', () => {
  it('202 equivalente para cualquier correo; código sellado, verificador sin el código y sin cuenta', async () => {
    const created = await start('  Persona@Example.INVALID ');
    expect(created).toMatchObject({ status: 202, replayed: false });
    expect(created.body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      expiraEn: '2026-11-30T12:10:00.000Z',
      reenvioDisponibleEn: '2026-11-30T12:01:00.000Z',
      vigenciaSegundos: 600,
      maximoIntentos: 5,
    });
    const known = await start('jugador@example.invalid');
    expect(Object.keys(known.body as object).sort()).toEqual(
      Object.keys(created.body as object).sort(),
    );
    const row = (await rows()).find((r) => r.correo_destino === EMAIL);
    expect(row).toMatchObject({
      clase: 'CODIGO',
      finalidad: 'ENTRADA_ARCO',
      cuenta_id: null,
      correo_destino: EMAIL,
      sellado: true,
    });
    const code = await codeOf(row.id);
    expect(row.verificador_hash.toString('latin1')).not.toContain(code);
    expect(
      row.verificador_hash.equals(
        protection.privacyIntakeCodeVerifier(row.id, EMAIL, code),
      ),
    ).toBe(true);
  });

  it('misma clave: replay; correo inválido 422; antes de 60 s y tras 5 por hora: 429 con espera', async () => {
    const key = randomUUID();
    const first = await start(EMAIL, key);
    const replay = await start(EMAIL, key);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(await start('no-es-correo')).toMatchObject({ status: 422 });
    expect(await start()).toMatchObject({
      status: 429,
      body: { code: 'RATE_LIMITED', retryAfterSeconds: 60 },
    });
    for (let i = 0; i < 4; i++) {
      now = new Date(now.getTime() + 61_000);
      expect((await start()).status).toBe(202);
    }
    now = new Date(now.getTime() + 61_000);
    const limited = await start();
    expect(limited).toMatchObject({ status: 429 });
    expect(
      (limited.body as { retryAfterSeconds: number }).retryAfterSeconds,
    ).toBeGreaterThan(60);
    // Only the newest code stays open.
    expect((await rows()).filter((r) => r.usado_en === null)).toHaveLength(1);
  });

  it('reenvío: espera de 60 s, invalida el anterior y emite otro desafío; ajeno o cerrado 404', async () => {
    const created = await start();
    const id = (created.body as { id: string }).id;
    expect(await service.resend(id, randomUUID(), randomUUID())).toMatchObject({
      status: 429,
      body: { retryAfterSeconds: 60 },
    });
    now = new Date(now.getTime() + 60_000);
    const resent = await service.resend(id, randomUUID(), randomUUID());
    expect(resent.status).toBe(202);
    const next = (resent.body as { id: string }).id;
    expect(next).not.toBe(id);
    const all = await rows();
    expect(all.find((r) => r.id === id)?.usado_en).not.toBeNull();
    expect(all.find((r) => r.id === next)?.usado_en).toBeNull();
    expect(await service.resend(id, randomUUID(), randomUUID())).toMatchObject({
      status: 404,
    });
    expect(
      await service.resend(randomUUID(), randomUUID(), randomUUID()),
    ).toMatchObject({ status: 404 });
  });

  it('verificación: token de 30 min con verificador, alcance limitado; el código es de un solo uso', async () => {
    const id = ((await start()).body as { id: string }).id;
    const code = await codeOf(id);
    const key = randomUUID();
    const verified = await service.verify(
      id,
      { codigo: code },
      key,
      randomUUID(),
    );
    expect(verified).toMatchObject({ status: 200, replayed: false });
    const body = verified.body as { intakeToken: string; expiresIn: number };
    expect(body.expiresIn).toBe(1800);
    expect(body.intakeToken.length).toBeGreaterThanOrEqual(32);
    const replay = await service.verify(
      id,
      { codigo: code },
      key,
      randomUUID(),
    );
    expect(replay).toEqual({ ...verified, replayed: true });

    const credential = (await rows()).find(
      (r) => r.clase === 'TOKEN_ENTRADA_ARCO',
    );
    expect(credential).toMatchObject({
      finalidad: 'ENTRADA_ARCO',
      desafio_padre_id: id,
      correo_destino: EMAIL,
      cuenta_id: null,
      sellado: false,
    });
    expect(credential.expira_en.toISOString()).toBe('2026-11-30T12:30:00.000Z');
    expect(credential.verificador_hash.toString('latin1')).not.toContain(
      body.intakeToken,
    );
    const { rows: stored } = await h.operator.query(
      'SELECT respuesta_cifrada FROM criterika.controles_idempotencia',
    );
    for (const r of stored)
      expect(String(r.respuesta_cifrada)).not.toContain(body.intakeToken);

    expect(await service.authenticate(`Bearer ${body.intakeToken}`)).toEqual({
      credentialId: credential.id,
      email: EMAIL,
    });
    expect(await service.authenticate(body.intakeToken)).toBeNull();
    expect(
      await service.authenticate(`Bearer ${body.intakeToken.slice(0, -2)}xx`),
    ).toBeNull();
    // A player access token is never an intake token.
    const player = await h.login();
    expect(
      await service.authenticate(`Bearer ${player.accessToken}`),
    ).toBeNull();

    expect(
      await service.verify(id, { codigo: code }, randomUUID(), randomUUID()),
    ).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });
    now = new Date('2026-11-30T12:30:00Z');
    expect(await service.authenticate(`Bearer ${body.intakeToken}`)).toBeNull();
  });

  it('cinco códigos erróneos cierran el desafío; vencido responde CODE_EXPIRED', async () => {
    const id = ((await start()).body as { id: string }).id;
    const code = await codeOf(id);
    for (let i = 0; i < 5; i++)
      expect(
        await service.verify(
          id,
          { codigo: wrong(code) },
          randomUUID(),
          randomUUID(),
        ),
      ).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });
    const [row] = await rows();
    expect(row).toMatchObject({ intentos_fallidos: 5, sellado: false });
    expect(row.usado_en).not.toBeNull();
    expect(
      await service.verify(id, { codigo: code }, randomUUID(), randomUUID()),
    ).toMatchObject({ status: 401, body: { code: 'CODE_INVALID' } });

    now = new Date(now.getTime() + 3_600_000);
    const other = ((await start()).body as { id: string }).id;
    const otherCode = await codeOf(other);
    now = new Date(now.getTime() + 600_000);
    expect(
      await service.verify(
        other,
        { codigo: otherCode },
        randomUUID(),
        randomUUID(),
      ),
    ).toMatchObject({ status: 401, body: { code: 'CODE_EXPIRED' } });
    expect(
      await service.verify(other, { codigo: '12' }, randomUUID(), randomUUID()),
    ).toMatchObject({ status: 422 });
  });

  it('concurrencia: dos verificaciones del mismo código esperan el bloqueo y solo una emite token', async () => {
    const id = ((await start()).body as { id: string }).id;
    const code = await codeOf(id);
    const blocker = await h.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT 1 FROM criterika.desafios_verificacion WHERE id=$1 FOR UPDATE',
        [id],
      );
      const pid = (
        await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0].pid;
      const first = service.verify(
        id,
        { codigo: code },
        randomUUID(),
        randomUUID(),
      );
      const second = service.verify(
        id,
        { codigo: code },
        randomUUID(),
        randomUUID(),
      );
      await waitForBlockedBy(h.operator, pid);
      await blocker.query('COMMIT');
      const results = await Promise.all([first, second]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    expect(
      (await rows()).filter((r) => r.clase === 'TOKEN_ENTRADA_ARCO'),
    ).toHaveLength(1);
  });
});
