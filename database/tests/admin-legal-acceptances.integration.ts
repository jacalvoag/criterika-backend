import { PostgresLegalDraftRepository } from '../../src/modules/legal/repositories/legal-draft.repository.js';
import { PostgresLegalPublicationRepository } from '../../src/modules/legal/repositories/legal-publication.repository.js';
import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import {
  AdminPlayerService,
  type AdminPlayerDependencies,
} from '../../src/modules/accounts/admin-player.service.js';
import { PostgresAdminPlayerWriteRepository } from '../../src/modules/accounts/repositories/admin-player-write.repository.js';
import { PostgresAdminLegalAcceptanceRepository } from '../../src/modules/accounts/repositories/admin-legal-acceptance.repository.js';
import { PostgresLegalAcceptanceRepository } from '../../src/modules/legal/repositories/legal-acceptance.repository.js';
import { PostgresLegalRegistrationRepository } from '../../src/modules/legal/repositories/registration-legal.repository.js';
import { RegistrationLegalService } from '../../src/modules/legal/registration-legal.service.js';
import { AdminWriteExecutor } from '../../src/modules/security/admin-write-executor.js';
import { AdminPageCursor } from '../../src/modules/security/admin-page-cursor.js';
import { AdminSessionsService } from '../../src/modules/security/admin-sessions.service.js';
import type { VerifiedAdmin } from '../../src/modules/security/admin-session-verifier.js';
import {
  authHarness,
  PLAYER_ID,
  OTHER_PLAYER_ID,
} from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const TERMS = '00000000-0000-4000-8000-000000000101';
const PRIVACY = '00000000-0000-4000-8000-000000000102';
const MOTIVO = 'Comprobación de evidencia solicitada por el titular.';
const sessions = new AdminSessionsService(h.sessionRepo, h.signer);
const originals = new PostgresLegalAcceptanceRepository(
  new RegistrationLegalService(
    new PostgresLegalRegistrationRepository({
      responsibleName: 'Prueba',
      contactEmail: 'prueba@example.invalid',
      postalAddress: 'Prueba',
    }),
  ),
);
const service = new AdminPlayerService({
  executor: new AdminWriteExecutor({
    runner: h.runner,
    sessions: h.access,
    idempotency: new IdempotencyStore(Buffer.alloc(32, 5), Buffer.alloc(32, 6)),
  }),
  writes: new PostgresAdminPlayerWriteRepository(),
  acceptances: new PostgresAdminLegalAcceptanceRepository(originals),
  acceptanceCursors: new AdminPageCursor(
    Buffer.alloc(32, 7),
    'player-legal-acceptances',
  ),
} as AdminPlayerDependencies);
let admin: VerifiedAdmin;
const query = (
  fields: { cursor?: string; limit?: number } = {},
  playerId = PLAYER_ID,
  key = randomUUID(),
) =>
  service.accessLegalAcceptances(admin, {
    playerId,
    key,
    requestId: randomUUID(),
    fields: {
      motivo: MOTIVO,
      solicitudPrivacidadId: null,
      limit: fields.limit ?? 20,
      cursor: fields.cursor,
    },
  });
const count = async (table: string) =>
  Number(
    (
      await h.operator.query(
        `SELECT count(*)::int AS n FROM criterika.${table}`,
      )
    ).rows[0].n,
  );
const seed = async (
  id: string,
  owner: string,
  time: string,
  ip: string | null = '192.0.2.77',
) =>
  h.asOperator([
    [
      `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip) VALUES($1,$2,$3,$4,true,true,$5,$6)`,
      [id, owner, TERMS, PRIVACY, time, ip],
    ],
    [
      'INSERT INTO criterika.aceptacion_finalidades VALUES($1,$2,$3)',
      [id, PRIVACY, 'cuenta'],
    ],
  ]);
beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
  const session = await h.runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) => sessions.issueForAdmin(tx, ADMIN, new Date()),
  );
  await h.operator.query(
    'UPDATE criterika.sesiones SET identidad_confirmada_en=now() WHERE id=$1',
    [session.sessionId],
  );
  admin = {
    accountId: ADMIN,
    sessionId: session.sessionId,
    actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
    identityConfirmedAt: new Date(),
    permissions: ['ADMIN_MANAGE'],
  };
});
afterAll(() => h.close());

describe('historial administrativo de aceptaciones con PostgreSQL local desechable', () => {
  it('pagina cronológicamente solo el titular y devuelve los textos/versiones históricos e IP sin máscara', async () => {
    const older = randomUUID(),
      newer = randomUUID();
    await seed(older, PLAYER_ID, '2026-11-24T10:00:00.000001Z');
    await seed(newer, PLAYER_ID, '2026-11-24T10:00:00.000002Z', null);
    await seed(randomUUID(), OTHER_PLAYER_ID, '2026-11-24T11:00:00Z');
    const first = await query({ limit: 1 });
    expect(first.kind).toBe('saved');
    if (first.kind !== 'saved' || !first.body?.nextCursor)
      throw new Error('page');
    expect(first.body.items.map((a) => a.id)).toEqual([newer]);
    expect(first.body.items[0]).toMatchObject({
      usuarioId: PLAYER_ID,
      ip: null,
      terminos: { id: TERMS, version: 'prueba-1' },
      aviso: { id: PRIVACY, version: 'prueba-1' },
      finalidades: [
        { codigo: 'cuenta', descripcion: 'Finalidad ficticia presentada.' },
      ],
    });
    expect(first.body.items[0].terminos.sha256).toMatch(/^[a-f0-9]{64}$/);
    const second = await query({ limit: 1, cursor: first.body.nextCursor });
    if (second.kind !== 'saved' || !second.body) throw new Error('page');
    expect(second.body.items.map((a) => a.id)).toEqual([older]);
    expect(second.body.items[0].ip).toBe('192.0.2.77');
    expect(second.body.nextCursor).toBeNull();
    expect(
      (
        await h.operator.query(
          "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES' AND administrador_id=$1 AND motivo=$2",
          [ADMIN, MOTIVO],
        )
      ).rows[0].n,
    ).toBe(2);
  });

  it('conserva las versiones y finalidades históricas después de publicar un aviso nuevo', async () => {
    await seed(randomUUID(), PLAYER_ID, '2026-11-24T10:00:00Z');
    const drafts = new PostgresLegalDraftRepository();
    const publication = new PostgresLegalPublicationRepository({
      responsibleName: 'Prueba',
      contactEmail: 'prueba@example.invalid',
      postalAddress: 'Prueba',
    });
    const published = await h.runner.run(
      {
        tipo: 'ADMINISTRADOR',
        actorId: ADMIN,
        requestId: randomUUID(),
        motivo: MOTIVO,
      },
      async (tx) => {
        const draft = await drafts.create(tx, {
          tipo: 'AVISO_PRIVACIDAD',
          version: 'prueba-2',
          tipoCambio: 'CONTRACTUAL',
          contenidoMarkdown:
            'Texto ficticio de una versión posterior a la aceptación histórica.',
          finalidades: [
            {
              id: 'cuenta',
              descripcion:
                'Descripción nueva que no corresponde al consentimiento anterior.',
              necesaria: true,
            },
          ],
        });
        if (draft.kind !== 'saved') throw new Error('draft');
        return publication.publish(tx, draft.document.id, 1n, true);
      },
    );
    expect(published.kind).toBe('saved');
    const result = await query();
    if (result.kind !== 'saved' || !result.body) throw new Error('page');
    expect(result.body.items[0].aviso).toMatchObject({
      id: PRIVACY,
      version: 'prueba-1',
    });
    expect(result.body.items[0].finalidades).toEqual([
      { codigo: 'cuenta', descripcion: 'Finalidad ficticia presentada.' },
    ]);
  });

  it('una repetición conserva la respuesta y no duplica la evidencia; cambiar el cuerpo con la misma clave se rechaza', async () => {
    const key = randomUUID();
    const first = await query({}, PLAYER_ID, key);
    const before = await count('eventos_auditoria');
    const replay = await query({}, PLAYER_ID, key);
    expect(replay).toMatchObject({ kind: 'saved', replayed: true });
    if (first.kind !== 'saved' || replay.kind !== 'saved')
      throw new Error('saved');
    expect(replay.body).toEqual(first.body);
    expect(await count('eventos_auditoria')).toBe(before);
    expect(await query({ limit: 1 }, PLAYER_ID, key)).toMatchObject({
      kind: 'rejected',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('rechaza un cursor de otro titular y una identidad vencida sin registrar accesos', async () => {
    for (const at of ['2026-11-24T10:00:00Z', '2026-11-24T11:00:00Z'])
      await seed(randomUUID(), PLAYER_ID, at);
    const first = await query({ limit: 1 });
    if (first.kind !== 'saved' || !first.body?.nextCursor)
      throw new Error('page');
    const before = await count('eventos_auditoria');
    expect(
      await query({ cursor: first.body.nextCursor }, OTHER_PLAYER_ID),
    ).toMatchObject({ kind: 'rejected', code: 'INVALID_CURSOR' });
    await h.operator.query(
      "UPDATE criterika.sesiones SET identidad_confirmada_en=now()-interval '6 minutes' WHERE id=$1",
      [admin.sessionId],
    );
    expect(await query()).toMatchObject({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect(await count('eventos_auditoria')).toBe(before);
  });

  it('si la auditoría falla, se revierte también la respuesta idempotente y no se entrega IP', async () => {
    const before = await count('controles_idempotencia');
    await h.operator
      .query(`CREATE FUNCTION criterika.fallar_acceso_prueba() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Fallo de prueba de auditoria'; END $$;
      CREATE TRIGGER fallo_acceso_prueba BEFORE INSERT ON criterika.eventos_auditoria FOR EACH ROW WHEN(NEW.accion='ACCESO_DATOS_PERSONALES') EXECUTE FUNCTION criterika.fallar_acceso_prueba()`);
    try {
      await expect(query()).rejects.toThrow('Fallo de prueba de auditoria');
      expect(await count('controles_idempotencia')).toBe(before);
    } finally {
      await h.operator.query(
        'DROP TRIGGER fallo_acceso_prueba ON criterika.eventos_auditoria; DROP FUNCTION criterika.fallar_acceso_prueba()',
      );
    }
  });
});
