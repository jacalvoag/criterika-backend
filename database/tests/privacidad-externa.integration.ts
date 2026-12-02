import { restrictAccountForCancellation } from '../../src/operations/privacy/privacy-cases.js';
import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { RegistrationTransactionLocks } from '../../src/infrastructure/registration/registration-transaction-locks.js';
import { RegistrationUnitOfWork } from '../../src/infrastructure/registration/registration-unit-of-work.js';
import { SecurityMailProtection } from '../../src/infrastructure/registration/security-mail-protection.js';
import { ExternalPrivacyService } from '../../src/modules/privacy/external-privacy.js';
import { PlayerPrivacyService } from '../../src/modules/privacy/player-privacy.service.js';
import { PrivacyIntakeService } from '../../src/modules/privacy/privacy-intake.js';
import { PostgresExternalPrivacyRepository } from '../../src/modules/privacy/repositories/external-privacy.repository.js';
import { PostgresPlayerPrivacyRepository } from '../../src/modules/privacy/repositories/player-privacy.repository.js';
import { PostgresPrivacyIntakeRepository } from '../../src/modules/privacy/repositories/privacy-intake.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { PostgresPlayerSessionRepository } from '../../src/modules/security/repositories/registration-session.repository.js';
import { authHarness, PLAYER_ID } from './helpers/auth-harness.js';

const h = authHarness();
const protection = new SecurityMailProtection(
  Buffer.alloc(32, 41),
  Buffer.alloc(32, 42),
);
const unitOfWork = new RegistrationUnitOfWork(
  h.runner,
  h.idempotency,
  new PostgresPlayerSessionRepository(),
  new RegistrationTransactionLocks({} as never, {} as never),
);
const intake = new PrivacyIntakeService({
  runner: h.runner,
  unitOfWork,
  idempotency: h.idempotency,
  protection,
  intake: new PostgresPrivacyIntakeRepository(),
});
const external = new ExternalPrivacyService({
  runner: h.runner,
  unitOfWork,
  idempotency: h.idempotency,
  intake,
  cases: new PostgresExternalPrivacyRepository(),
});
const own = new PlayerPrivacyService({
  runner: h.runner,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  cases: new PostgresPlayerPrivacyRepository(),
  restrictForCancellation: restrictAccountForCancellation,
});
const body = {
  nombreSolicitante: 'Persona Solicitante',
  tipo: 'ACCESO',
  alcance: 'TODOS_MIS_DATOS',
  descripcion: 'Solicito una copia de mis datos personales.',
};

/** Verifies an address end to end and returns its intake identity. */
async function verified(email: string) {
  const challenge = await intake.start(
    { correo: email },
    randomUUID(),
    randomUUID(),
  );
  const id = (challenge.body as { id: string }).id;
  const { rows } = await h.operator.query(
    'SELECT mensaje_envio_cifrado FROM criterika.desafios_verificacion WHERE id=$1',
    [id],
  );
  const code = (
    protection.recoverMail(id, rows[0].mensaje_envio_cifrado) as {
      code: string;
    }
  ).code;
  const session = await intake.verify(
    id,
    { codigo: code },
    randomUUID(),
    randomUUID(),
  );
  const token = (session.body as { intakeToken: string }).intakeToken;
  const who = await intake.authenticate(`Bearer ${token}`);
  if (!who) throw new Error('sin credencial');
  return who;
}
const create = (
  who: Awaited<ReturnType<typeof verified>>,
  payload: unknown = body,
  key = randomUUID(),
) => external.create(who, payload, key, randomUUID());

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

describe('solicitudes por el canal externo verificado', () => {
  it('202 con folio y plazo; titular sin vincular, correo del token y nombre declarado', async () => {
    const who = await verified('persona@example.invalid');
    const key = randomUUID();
    const created = await create(who, body, key);
    expect(created).toMatchObject({ status: 202, replayed: false });
    expect(await create(who, body, key)).toEqual({
      ...created,
      replayed: true,
    });
    const { rows } = await h.operator.query(
      'SELECT id,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,estado FROM criterika.solicitudes_privacidad',
    );
    expect(rows).toEqual([
      {
        id: (created.body as { id: string }).id,
        titular_cuenta_id: null,
        nombre_solicitante: 'Persona Solicitante',
        correo_notificaciones: 'persona@example.invalid',
        tipo: 'ACCESO',
        estado: 'RECIBIDA',
      },
    ]);
  });

  it('un correo verificado de una cuenta no vincula ni expone el perfil', async () => {
    const who = await verified('jugador@example.invalid');
    await create(who);
    const { rows } = await h.operator.query(
      'SELECT titular_cuenta_id FROM criterika.solicitudes_privacidad',
    );
    expect(rows[0].titular_cuenta_id).toBeNull();
  });

  it('recupera folios del correo, incluidos los creados con sesión, con estado mínimo', async () => {
    const me = await h.authenticate((await h.login()).accessToken);
    const mine = await own.create(me, {
      input: {
        type: 'CANCELACION',
        scope: 'TODOS_MIS_DATOS',
        description: 'Solicito cancelar todos mis datos.',
        rectifications: [],
        purposes: [],
      },
      key: randomUUID(),
      requestId: randomUUID(),
    });
    if (mine.kind !== 'created') throw new Error('sin alta propia');
    // Sessions revoked by the deletion: the profile is gone, the channel is not.
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE cuenta_id=$1',
        [PLAYER_ID],
      ],
    ]);
    const who = await verified('JUGADOR@example.invalid');
    const page = await external.list(who, { cursor: undefined, limit: '1' });
    expect(page.status).toBe(200);
    const items = (page.body as { items: Record<string, unknown>[] }).items;
    expect(items).toEqual([
      {
        id: mine.receipt.id,
        folio: mine.receipt.folio,
        tipo: 'CANCELACION',
        estado: 'RECIBIDA',
        creadaEn: mine.receipt.creadaEn,
        limiteRespuestaEn: mine.receipt.limiteRespuestaEn,
        limiteEjecucionEn: null,
        mensaje: expect.any(String),
      },
    ]);
    expect(await external.get(who, mine.receipt.id)).toEqual({
      status: 200,
      body: items[0],
    });
    const other = await verified('otra-persona@example.invalid');
    expect(await external.get(other, mine.receipt.id)).toMatchObject({
      status: 404,
    });
    expect(
      (
        (await external.list(other, { cursor: undefined, limit: undefined }))
          .body as { items: unknown[] }
      ).items,
    ).toEqual([]);
  });

  it('paginación por cursor opaco ligada al correo; cursor ajeno o roto 400', async () => {
    const who = await verified('persona@example.invalid');
    for (const tipo of ['ACCESO', 'OPOSICION'])
      await create(who, {
        ...body,
        tipo,
        ...(tipo === 'OPOSICION' && { finalidadesIds: [] }),
      });
    const first = await external.list(who, { cursor: undefined, limit: '1' });
    const { items, nextCursor } = first.body as {
      items: { id: string }[];
      nextCursor: string;
    };
    expect(items).toHaveLength(1);
    const second = await external.list(who, { cursor: nextCursor, limit: '1' });
    expect((second.body as { items: { id: string }[] }).items[0].id).not.toBe(
      items[0].id,
    );
    expect(
      await external.list(who, { cursor: '%%%', limit: undefined }),
    ).toMatchObject({ status: 400, body: { code: 'INVALID_CURSOR' } });
    expect(
      await external.list(who, { cursor: undefined, limit: '0' }),
    ).toMatchObject({ status: 422 });
  });

  it('validación 422 sin efectos; cancelación total repetida del correo 409; credencial vencida 401', async () => {
    const who = await verified('persona@example.invalid');
    expect(await create(who, { ...body, nombreSolicitante: '' })).toMatchObject(
      {
        status: 422,
        body: {
          code: 'VALIDATION_FAILED',
          errors: [expect.objectContaining({ path: 'nombreSolicitante' })],
        },
      },
    );
    expect(
      await create(who, { ...body, correo: 'otra@example.invalid' }),
    ).toMatchObject({ status: 422 });
    expect(
      await create(who, {
        ...body,
        tipo: 'OPOSICION',
        finalidadesIds: ['NO_EXISTE'],
      }),
    ).toMatchObject({ status: 422 });
    const cancel = {
      ...body,
      tipo: 'CANCELACION',
      descripcion: 'Solicito cancelar todos mis datos.',
    };
    expect((await create(who, cancel)).status).toBe(202);
    const key = randomUUID();
    expect(await create(who, cancel, key)).toMatchObject({
      status: 409,
      body: { code: 'PRIVACY_REQUEST_PENDING' },
    });
    const count = async () =>
      (
        await h.operator.query(
          'SELECT count(*)::int AS n FROM criterika.solicitudes_privacidad',
        )
      ).rows[0].n;
    expect(await count()).toBe(1);
    // A rejection rolls the key back: nothing is stored to replay.
    expect(
      (
        await h.operator.query(
          'SELECT count(*)::int AS n FROM criterika.controles_idempotencia WHERE clave=$1',
          [key],
        )
      ).rows[0].n,
    ).toBe(0);
    await h.asOperator([
      [
        "UPDATE criterika.desafios_verificacion SET expira_en=now()-interval '1 second' WHERE id=$1",
        [who.credentialId],
      ],
    ]);
    expect(await create(who, { ...body, tipo: 'ACCESO' })).toMatchObject({
      status: 401,
      body: { code: 'AUTHENTICATION_REQUIRED' },
    });
    expect(await count()).toBe(1);
  });
});
