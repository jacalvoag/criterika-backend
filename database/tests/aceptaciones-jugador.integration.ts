import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { PlayerAcceptanceAccessService } from '../../src/modules/legal/player-acceptance-access.service.js';
import {
  decodeAcceptanceCursor,
  encodeAcceptanceCursor,
  PlayerAcceptancesService,
} from '../../src/modules/legal/player-acceptances.js';
import { PostgresLegalAcceptanceRepository } from '../../src/modules/legal/repositories/legal-acceptance.repository.js';
import { PostgresLegalDraftRepository } from '../../src/modules/legal/repositories/legal-draft.repository.js';
import { PostgresLegalPublicationRepository } from '../../src/modules/legal/repositories/legal-publication.repository.js';
import type { LegalDraftInput } from '../../src/modules/legal/repositories/legal-document.types.js';
import { PostgresLegalRegistrationRepository } from '../../src/modules/legal/repositories/registration-legal.repository.js';
import { RegistrationLegalService } from '../../src/modules/legal/registration-legal.service.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import {
  authHarness,
  OTHER_PLAYER_ID,
  PLAYER_ID,
} from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const TERMS = '00000000-0000-4000-8000-000000000101';
const PRIVACY = '00000000-0000-4000-8000-000000000102';
const IP = '192.0.2.77';
const configured = {
  responsibleName: 'Responsable ficticio',
  contactEmail: 'ficticio@example.invalid',
  postalAddress: 'Domicilio ficticio',
};
const unconfigured = {
  responsibleName: '',
  contactEmail: '',
  postalAddress: '',
};
const idempotency = new IdempotencyStore(
  Buffer.alloc(32, 5),
  Buffer.alloc(32, 6),
);
const management = new PostgresSessionManagementRepository();
let skew = 0;
let fixed: Date | null = null;
const clock = () => fixed ?? new Date(Date.now() + skew);
function serviceFor(privacy = configured) {
  const documents = new PostgresLegalRegistrationRepository(privacy);
  return new PlayerAcceptancesService({
    runner: h.runner,
    acceptances: new PostgresLegalAcceptanceRepository(
      new RegistrationLegalService(documents),
    ),
    management,
    idempotency,
    clock,
  });
}
const service = serviceFor();
const documents = new PostgresLegalRegistrationRepository(configured);
const access = new PlayerAcceptanceAccessService(
  documents,
  new PostgresLegalAcceptanceRepository(
    new RegistrationLegalService(documents),
  ),
);
const drafts = new PostgresLegalDraftRepository();
const publication = new PostgresLegalPublicationRepository(configured);

const selection = (extra: Record<string, unknown> = {}) => ({
  terminosVersionId: TERMS,
  avisoVersionId: PRIVACY,
  aceptaTerminos: true,
  reconoceAvisoPresentado: true,
  consienteFinalidadesIds: ['cuenta'],
  ...extra,
});
const asPlayer = async (email?: string) => {
  const s = await h.login(email);
  return { session: s, player: await h.authenticate(s.accessToken) };
};
const create = (
  player: Awaited<ReturnType<typeof asPlayer>>['player'],
  body: unknown = selection(),
  options: { key?: string; ip?: string; svc?: PlayerAcceptancesService } = {},
) =>
  (options.svc ?? service).create(player, {
    body,
    key: options.key ?? randomUUID(),
    ip: options.ip ?? IP,
    requestId: randomUUID(),
  });
const list = (
  player: Awaited<ReturnType<typeof asPlayer>>['player'],
  query: { cursor?: unknown; limit?: unknown } = {},
) => service.list(player, { cursor: query.cursor, limit: query.limit });
const evidence = async () =>
  (
    await h.operator.query(
      `SELECT a.*,host(a.ip) AS ip_text,
        ARRAY(SELECT finalidad_codigo FROM criterika.aceptacion_finalidades f WHERE f.aceptacion_id=a.id ORDER BY 1) AS finalidades
       FROM criterika.aceptaciones_legales a ORDER BY a.id`,
    )
  ).rows;
const claims = async () =>
  (
    await h.operator.query(
      "SELECT count(*)::int AS n FROM criterika.controles_idempotencia WHERE ruta_normalizada='/api/v1/me/acceptances'",
    )
  ).rows[0].n as number;
const seed = (id: string, account: string, stamp: string) =>
  h.asOperator([
    [
      `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
       VALUES($1,$2,$3,$4,true,true,$5::timestamptz,'192.0.2.20')`,
      [id, account, TERMS, PRIVACY, stamp],
    ],
    [
      'INSERT INTO criterika.aceptacion_finalidades(aceptacion_id,aviso_version_id,finalidad_codigo) VALUES($1,$2,$3)',
      [id, PRIVACY, 'cuenta'],
    ],
  ]);
const admin = <T>(work: (tx: PoolClient) => Promise<T>) =>
  h.runner.run(
    {
      tipo: 'ADMINISTRADOR',
      actorId: ADMIN,
      requestId: randomUUID(),
      motivo: 'Motivo ficticio de operación legal.',
    },
    work,
  );
const draftInput = (
  tipo: LegalDraftInput['tipo'],
  version: string,
  tipoCambio: LegalDraftInput['tipoCambio'] = 'CONTRACTUAL',
): LegalDraftInput => ({
  tipo,
  version,
  tipoCambio,
  contenidoMarkdown:
    'Texto legal ficticio suficientemente largo para las pruebas de publicación.',
  finalidades:
    tipo === 'TERMINOS'
      ? []
      : [
          {
            id: 'cuenta',
            descripcion: 'Finalidad presentada en la revisión ficticia.',
            necesaria: true,
          },
        ],
});
async function draft(input: LegalDraftInput) {
  const result = await admin((tx) => drafts.create(tx, input));
  if (result.kind !== 'saved') throw new Error('Borrador ficticio no creado.');
  return result.document.id;
}
const publish = (id: string, requires = true) =>
  admin((tx) => publication.publish(tx, id, 1n, requires, () => new Date()));
async function waitForShareLockWaiters(count: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await h.operator.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock_shared%' AND pid<>pg_backend_pid()`,
    );
    if (rows[0].n >= count) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('La solicitud no llegó a esperar la publicación.');
}

beforeAll(() => h.prepare());
beforeEach(async () => {
  skew = 0;
  fixed = null;
  await h.reset();
});
afterAll(() => h.close());

describe('historial propio', () => {
  it('sin evidencias: página vacía sin cursor', async () => {
    const { player } = await asPlayer();
    expect(await list(player)).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
  });

  it('varias evidencias: orden estable, cuenta correcta, campos exactos y paginación sin saltos', async () => {
    const { player } = await asPlayer();
    const ids = [1, 2, 3, 4, 5].map(
      (n) => `00000000-0000-4000-8000-00000000a00${n}`,
    );
    for (const [i, id] of ids.entries())
      await seed(id, PLAYER_ID, `2026-11-2${i}T12:00:00Z`);
    await seed(
      '00000000-0000-4000-8000-00000000b001',
      OTHER_PLAYER_ID,
      '2026-11-28T00:00:00Z',
    );
    const first = await list(player, { limit: '2' });
    expect(first.kind).toBe('page');
    if (first.kind !== 'page') return;
    expect(first.page.items.map((i) => i.id)).toEqual([ids[4], ids[3]]);
    expect(first.page.items[0]).toEqual({
      id: ids[4],
      usuarioId: PLAYER_ID,
      aceptadaEn: '2026-11-24T12:00:00.000Z',
      ip: '192.0.2.20',
      terminosVersionId: TERMS,
      avisoVersionId: PRIVACY,
      aceptaTerminos: true,
      reconoceAvisoPresentado: true,
      consienteFinalidadesIds: ['cuenta'],
    });
    const seen = [...first.page.items.map((i) => i.id)];
    let cursor = first.page.nextCursor;
    while (cursor) {
      const next = await list(player, { cursor, limit: '2' });
      if (next.kind !== 'page') throw new Error('página esperada');
      seen.push(...next.page.items.map((i) => i.id));
      cursor = next.page.nextCursor;
    }
    expect(seen).toEqual([...ids].reverse());
  });

  it('cursor de otra cuenta, inexistente o manipulado: INVALID_CURSOR sin revelar al otro titular', async () => {
    const { player } = await asPlayer();
    const foreign = '00000000-0000-4000-8000-00000000b001';
    await seed(foreign, OTHER_PLAYER_ID, '2026-11-28T00:00:00Z');
    for (const cursor of [
      encodeAcceptanceCursor(foreign),
      encodeAcceptanceCursor(randomUUID()),
      'no-es-un-cursor',
    ])
      expect(await list(player, { cursor })).toEqual({
        kind: 'rejected',
        code: 'INVALID_CURSOR',
      });
    expect(
      decodeAcceptanceCursor(encodeAcceptanceCursor(foreign)),
    ).toMatchObject({
      ok: true,
    });
  });

  it.each(['0', '101', 'x', '1.5'])('límite %s inválido', async (limit) => {
    const { player } = await asPlayer();
    expect(await list(player, { limit })).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
  });

  it('no depende de que exista una pareja vigente de documentos', async () => {
    const { player } = await asPlayer();
    await seed(
      '00000000-0000-4000-8000-00000000a001',
      PLAYER_ID,
      '2026-11-20T12:00:00Z',
    );
    await admin((tx) =>
      tx.query(
        "UPDATE criterika.versiones_documentos_legales SET es_vigente=false WHERE tipo='TERMINOS'",
      ),
    );
    const result = await list(player);
    expect(result.kind === 'page' && result.page.items).toHaveLength(1);
  });

  it('rechaza sesión revocada, vencida o cuenta no habilitada, también si cambia después del guard', async () => {
    const a = await asPlayer();
    const b = await asPlayer();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [a.session.sessionId],
      ],
    ]);
    const rejected = { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    expect(await list(a.player)).toEqual(rejected);
    expect(await create(a.player)).toEqual(rejected);
    skew = 400 * 86_400_000;
    expect(await list(b.player)).toEqual(rejected);
    skew = 0;
    expect((await list(b.player)).kind).toBe('page');
    await h.asOperator([
      [
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO',version=version+1 WHERE id=$1",
        [PLAYER_ID],
      ],
    ]);
    expect(await list(b.player)).toEqual(rejected);
    expect(await create(b.player)).toEqual(rejected);
    expect(await evidence()).toEqual([]);
  });
});

describe('registro de una aceptación', () => {
  it('una evidencia con sus finalidades, IP de la conexión y fecha del servidor', async () => {
    const { player } = await asPlayer();
    const before = Date.now();
    const result = await create(
      player,
      selection({ consienteFinalidadesIds: ['cuenta'] }),
      { ip: '2001:db8::7' },
    );
    expect(result).toMatchObject({ kind: 'created', replayed: false });
    const rows = await evidence();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cuenta_id: PLAYER_ID,
      terminos_version_id: TERMS,
      aviso_version_id: PRIVACY,
      ip_text: '2001:db8::7',
      finalidades: ['cuenta'],
    });
    expect(rows[0].aceptada_en.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(rows[0].aceptada_en.getTime()).toBeLessThanOrEqual(
      Date.now() + 1000,
    );
    if (result.kind === 'created')
      expect(result.acceptance).toMatchObject({
        id: rows[0].id,
        usuarioId: PLAYER_ID,
        ip: '2001:db8::7',
      });
  });

  it('IP, fecha, cuenta y campos operativos del cuerpo se rechazan y no se persisten', async () => {
    const { player } = await asPlayer();
    for (const extra of [
      { ip: '203.0.113.9' },
      { aceptadaEn: '2001-01-01T00:00:00Z' },
      { usuarioId: OTHER_PLAYER_ID },
      { estado: 'ACEPTADA' },
    ])
      expect(await create(player, selection(extra))).toEqual({
        kind: 'rejected',
        code: 'VALIDATION_FAILED',
      });
    expect(await evidence()).toEqual([]);
    expect(await claims()).toBe(0);
  });

  it.each([
    [{ aceptaTerminos: false }],
    [{ reconoceAvisoPresentado: undefined }],
    [{ aceptaTerminos: 'true' }],
    [{ terminosVersionId: 'x' }],
    [{ consienteFinalidadesIds: ['cuenta', 'cuenta'] }],
    [{ consienteFinalidadesIds: ['desconocida'] }],
    [{ consienteFinalidadesIds: [] }],
  ])(
    'selección inválida %j: 422 sin evidencia ni reclamación',
    async (extra) => {
      const { player } = await asPlayer();
      expect(await create(player, selection(extra))).toEqual({
        kind: 'rejected',
        code: 'VALIDATION_FAILED',
      });
      expect(await evidence()).toEqual([]);
      expect(await claims()).toBe(0);
    },
  );

  it('versiones desactualizadas: 409 sin evidencia ni reclamación residual', async () => {
    const { player } = await asPlayer();
    expect(
      await create(player, selection({ terminosVersionId: randomUUID() })),
    ).toEqual({ kind: 'rejected', code: 'LEGAL_VERSION_OUTDATED' });
    expect(await evidence()).toEqual([]);
    expect(await claims()).toBe(0);
  });

  it('configuración legal incompleta: 503 sin evidencia ni reclamación residual', async () => {
    const { player } = await asPlayer();
    expect(
      await create(player, selection(), { svc: serviceFor(unconfigured) }),
    ).toEqual({ kind: 'rejected', code: 'LEGAL_CONFIGURATION_MISSING' });
    expect(await evidence()).toEqual([]);
    expect(await claims()).toBe(0);
  });

  it('el historial anterior no cambia con una nueva aceptación ni con su replay', async () => {
    const { player } = await asPlayer();
    await seed(
      '00000000-0000-4000-8000-00000000a001',
      PLAYER_ID,
      '2026-11-20T12:00:00Z',
    );
    const before = (await evidence())[0];
    const key = randomUUID();
    await create(player, selection(), { key });
    await create(player, selection(), { key });
    const rows = await evidence();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === before.id)).toEqual(before);
  });

  it('aceptar resuelve la pendiente y no cambia sanciones, estado ni saldos', async () => {
    const { player } = await asPlayer();
    await admin((tx) =>
      tx.query(
        `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
         VALUES($1,$2,'BLOQUEO','Motivo privado ficticio',$3,now()-interval '1 hour',NULL)`,
        [randomUUID(), PLAYER_ID, ADMIN],
      ),
    );
    const snapshot = async () => ({
      states: (
        await h.operator.query(
          'SELECT * FROM criterika.estados_jugador ORDER BY cuenta_id',
        )
      ).rows,
      sanctions: (
        await h.operator.query('SELECT * FROM criterika.sanciones ORDER BY id')
      ).rows,
      gems: (
        await h.operator.query('SELECT * FROM criterika.movimientos_gemas')
      ).rows,
    });
    const pending = () => h.runner.read((tx) => access.pending(tx, PLAYER_ID));
    expect(await pending()).toEqual({ ok: true, pending: true });
    const before = await snapshot();
    expect(await create(player)).toMatchObject({ kind: 'created' });
    expect(await pending()).toEqual({ ok: true, pending: false });
    expect(await snapshot()).toEqual(before);
  });

  it('una revisión editorial posterior no elimina un cambio contractual pendiente', async () => {
    const { player } = await asPlayer();
    await create(player);
    const contractual = await draft(draftInput('TERMINOS', 'prueba-2'));
    expect((await publish(contractual)).kind).toBe('saved');
    const editorial = await draft(
      draftInput('TERMINOS', 'prueba-3', 'EDITORIAL'),
    );
    expect((await publish(editorial, false)).kind).toBe('saved');
    expect(await h.runner.read((tx) => access.pending(tx, PLAYER_ID))).toEqual({
      ok: true,
      pending: true,
    });
    expect(await create(player)).toEqual({
      kind: 'rejected',
      code: 'LEGAL_VERSION_OUTDATED',
    });
    expect(
      await create(player, selection({ terminosVersionId: editorial })),
    ).toMatchObject({ kind: 'created' });
    expect(await h.runner.read((tx) => access.pending(tx, PLAYER_ID))).toEqual({
      ok: true,
      pending: false,
    });
  });
});

describe('idempotencia', () => {
  it('misma clave y misma solicitud en paralelo: un efecto y un replay con la evidencia original', async () => {
    const { player } = await asPlayer();
    const key = randomUUID();
    const results = await Promise.all([
      create(player, selection(), { key, ip: '192.0.2.1' }),
      create(player, selection(), { key, ip: '192.0.2.2' }),
    ]);
    const created = results.flatMap((r) => (r.kind === 'created' ? [r] : []));
    expect(created).toHaveLength(2);
    expect(created.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(created[0].acceptance).toEqual(created[1].acceptance);
    const rows = await evidence();
    expect(rows).toHaveLength(1);
    // El reintento no cambia la IP ni la fecha de la evidencia original.
    expect(rows[0].ip_text).toBe(created[0].acceptance.ip);
    expect(rows[0].aceptada_en.toISOString()).toBe(
      created[0].acceptance.aceptadaEn,
    );
  });

  it('representaciones equivalentes (mayúsculas y orden) son la misma solicitud', async () => {
    const { player } = await asPlayer();
    const key = randomUUID();
    await create(player, selection(), { key });
    const again = await create(
      player,
      selection({ terminosVersionId: TERMS.toUpperCase() }),
      { key },
    );
    expect(again).toMatchObject({ kind: 'created', replayed: true });
    expect(await evidence()).toHaveLength(1);
  });

  it('misma clave con otra selección: conflicto sin segundo efecto', async () => {
    const { player } = await asPlayer();
    const key = randomUUID();
    await create(player, selection(), { key });
    expect(
      await create(player, selection({ terminosVersionId: randomUUID() }), {
        key,
      }),
    ).toEqual({ kind: 'rejected', code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await evidence()).toHaveLength(1);
  });

  it('un replay tras publicar una versión posterior devuelve la evidencia original y no acepta la nueva', async () => {
    const { player } = await asPlayer();
    const key = randomUUID();
    const first = await create(player, selection(), { key });
    const next = await draft(draftInput('TERMINOS', 'prueba-2'));
    await publish(next);
    const replay = await create(player, selection(), { key });
    expect(replay).toMatchObject({ kind: 'created', replayed: true });
    expect(
      replay.kind === 'created' &&
        first.kind === 'created' &&
        replay.acceptance,
    ).toEqual(first.kind === 'created' ? first.acceptance : null);
    expect(await evidence()).toHaveLength(1);
    expect(await create(player)).toEqual({
      kind: 'rejected',
      code: 'LEGAL_VERSION_OUTDATED',
    });
  });

  it('un replay exige sesión vigente', async () => {
    const { player } = await asPlayer();
    const key = randomUUID();
    await create(player, selection(), { key });
    skew = 400 * 86_400_000;
    expect(await create(player, selection(), { key })).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });
});

describe('vencimiento de la marca idempotente durante la espera de su fila', () => {
  /**
   * Creates the acceptance with key K, shortens its confirmed mark to expire
   * at T, locks the mark from another connection, starts a replay from the
   * real service and, once it is waiting on the row, moves the injected clock
   * to `replayAt(T)` before releasing the row.
   */
  async function replayWhileRowIsLocked(replayAt: (expiresAt: Date) => Date) {
    const { player } = await asPlayer();
    const key = randomUUID();
    const first = await create(player, selection(), { key });
    if (first.kind !== 'created')
      throw new Error('Aceptación inicial fallida.');
    await h.asOperator([
      [
        `UPDATE criterika.controles_idempotencia SET expira_en=creado_en+interval '1 hour'
         WHERE ruta_normalizada='/api/v1/me/acceptances'`,
      ],
    ]);
    const { rows } = await h.operator.query<{ expira_en: Date }>(
      "SELECT expira_en FROM criterika.controles_idempotencia WHERE ruta_normalizada='/api/v1/me/acceptances'",
    );
    const expiresAt = rows[0].expira_en;
    // The requesting session stays valid well beyond T.
    expect(
      (
        await h.operator.query(
          "SELECT expira_en > $1::timestamptz + interval '1 day' AS ok FROM criterika.sesiones WHERE id=$2",
          [expiresAt, player.sessionId],
        )
      ).rows[0].ok,
    ).toBe(true);
    const evidenceBefore = await evidence();
    const blocker = await h.operator.connect();
    let pending: Promise<Awaited<ReturnType<typeof create>>> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        "SELECT id FROM criterika.controles_idempotencia WHERE ruta_normalizada='/api/v1/me/acceptances' FOR UPDATE",
      );
      const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid as number;
      pending = create(player, selection(), { key });
      const deadline = Date.now() + 5000;
      for (;;) {
        const { rows: waiting } = await h.operator.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE wait_event_type='Lock' AND query LIKE '%controles_idempotencia%'
             AND pid<>$1 AND pid<>pg_backend_pid()`,
          [blockerPid],
        );
        if (waiting[0].n >= 1) break;
        if (Date.now() > deadline)
          throw new Error('El replay no llegó a esperar la fila de la marca.');
        await new Promise((r) => setTimeout(r, 20));
      }
      fixed = replayAt(expiresAt);
      await blocker.query('COMMIT');
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    const outcome = await pending;
    return { first, outcome, evidenceBefore };
  }

  it('al llegar a T durante la espera: STATE_CONFLICT, sin segunda aceptación ni cambios en la evidencia', async () => {
    const { outcome, evidenceBefore } = await replayWhileRowIsLocked((t) => t);
    expect(outcome).toEqual({ kind: 'rejected', code: 'STATE_CONFLICT' });
    expect(await evidence()).toEqual(evidenceBefore);
    expect(evidenceBefore).toHaveLength(1);
  });

  it('un instante antes de T: replay de la misma aceptación, sin otra nueva', async () => {
    const { first, outcome, evidenceBefore } = await replayWhileRowIsLocked(
      (t) => new Date(t.getTime() - 1),
    );
    expect(outcome).toEqual({
      kind: 'created',
      acceptance: first.kind === 'created' ? first.acceptance : null,
      replayed: true,
    });
    expect(await evidence()).toEqual(evidenceBefore);
  });
});

describe('publicación concurrente', () => {
  async function publishWhileWaiting(
    attempt: () => Promise<unknown>,
    afterPublishing?: () => void,
  ) {
    const id = await draft(draftInput('TERMINOS', 'prueba-2'));
    let pending: Promise<unknown> | undefined;
    await admin(async (tx) => {
      const saved = await publication.publish(
        tx,
        id,
        1n,
        true,
        () => new Date(),
      );
      expect(saved.kind).toBe('saved');
      // La solicitud entra mientras la publicación retiene su bloqueo.
      pending = attempt();
      await waitForShareLockWaiters(1);
      afterPublishing?.();
    });
    return { id, outcome: await pending };
  }

  it('clave nueva con la selección anterior: espera la publicación y se rechaza como desactualizada', async () => {
    const { player } = await asPlayer();
    const { outcome } = await publishWhileWaiting(() => create(player));
    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'LEGAL_VERSION_OUTDATED',
    });
    expect(await evidence()).toEqual([]);
    expect(await claims()).toBe(0);
  });

  it('clave nueva con la selección publicada: acepta la versión vigente tras esperar', async () => {
    const { player } = await asPlayer();
    const id = await draft(draftInput('TERMINOS', 'prueba-2'));
    let pending: Promise<unknown> | undefined;
    await admin(async (tx) => {
      await publication.publish(tx, id, 1n, true, () => new Date());
      pending = create(player, selection({ terminosVersionId: id }));
      await waitForShareLockWaiters(1);
    });
    expect(await pending).toMatchObject({ kind: 'created' });
    expect((await evidence())[0].terminos_version_id).toBe(id);
  });

  it('una sesión que vence mientras espera el bloqueo legal revierte evidencia, finalidades y reclamación', async () => {
    const { player } = await asPlayer();
    const id = await draft(draftInput('TERMINOS', 'prueba-2'));
    let pending: Promise<unknown> | undefined;
    await admin(async (tx) => {
      await publication.publish(tx, id, 1n, true, () => new Date());
      pending = create(player, selection({ terminosVersionId: id }));
      await waitForShareLockWaiters(1);
      // El reloj avanza más allá de la expiración mientras la solicitud espera.
      skew = 400 * 86_400_000;
    });
    expect(await pending).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    skew = 0;
    expect(await evidence()).toEqual([]);
    expect(
      (
        await h.operator.query(
          'SELECT count(*)::int AS n FROM criterika.aceptacion_finalidades',
        )
      ).rows[0].n,
    ).toBe(0);
    expect(await claims()).toBe(0);
  });
});
