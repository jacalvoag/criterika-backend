import { restrictAccountForCancellation } from '../../src/operations/privacy/privacy-cases.js';
import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import type { PrivacyRequestInput } from '../../src/modules/privacy/player-privacy-input.js';
import {
  encodePrivacyCursor,
  PlayerPrivacyService,
} from '../../src/modules/privacy/player-privacy.service.js';
import { PostgresPlayerPrivacyRepository } from '../../src/modules/privacy/repositories/player-privacy.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness, PLAYER_ID } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const service = new PlayerPrivacyService({
  runner: h.runner,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  cases: new PostgresPlayerPrivacyRepository(),
  restrictForCancellation: restrictAccountForCancellation,
});
const access: PrivacyRequestInput = {
  type: 'ACCESO',
  scope: 'TODOS_MIS_DATOS',
  description: 'Solicito una copia de mis datos personales.',
  rectifications: [],
  purposes: [],
};
const cancellation: PrivacyRequestInput = {
  ...access,
  type: 'CANCELACION',
  description: 'Solicito cancelar todos mis datos.',
};
const player = async (email?: string) =>
  h.authenticate((await h.login(email)).accessToken);
const create = async (
  who: Awaited<ReturnType<typeof player>>,
  input = access,
  key = randomUUID(),
) => service.create(who, { input, key, requestId: randomUUID() });
const cases = async () =>
  (
    await h.operator.query(
      'SELECT id,titular_cuenta_id,tipo,alcance,estado,recibida_en,limite_respuesta_en,correo_notificaciones,rectificaciones_solicitadas FROM criterika.solicitudes_privacidad ORDER BY recibida_en',
    )
  ).rows;

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

describe('privacidad propia del jugador con PostgreSQL', () => {
  it('admite con folio, plazo de 20 días y canal de la cuenta; lista y detalla lo propio', async () => {
    const me = await player();
    const created = await create(me);
    expect(created.kind).toBe('created');
    if (created.kind !== 'created') return;
    const [row] = await cases();
    expect(row).toMatchObject({
      id: created.receipt.id,
      titular_cuenta_id: PLAYER_ID,
      tipo: 'ACCESO',
      estado: 'RECIBIDA',
      correo_notificaciones: 'jugador@example.invalid',
    });
    expect(row.limite_respuesta_en.getTime() - row.recibida_en.getTime()).toBe(
      20 * 86_400_000,
    );
    expect(created.receipt).toEqual({
      id: row.id,
      folio: row.id,
      estado: 'RECIBIDA',
      creadaEn: row.recibida_en.toISOString(),
      limiteRespuestaEn: row.limite_respuesta_en.toISOString(),
      mensaje: expect.any(String),
    });
    const detail = await service.get(me, created.receipt.id);
    expect(detail).toEqual({
      kind: 'request',
      request: {
        id: row.id,
        folio: row.id,
        tipo: 'ACCESO',
        estado: 'RECIBIDA',
        alcance: 'TODOS_MIS_DATOS',
        descripcion: access.description,
        creadaEn: row.recibida_en.toISOString(),
        limiteRespuestaEn: row.limite_respuesta_en.toISOString(),
        limiteEjecucionEn: null,
        identidadVerificada: false,
        resolucion: null,
        completadaEn: null,
        version: 1,
        rectificacionesSolicitadas: [],
        finalidadesSolicitadasIds: [],
        mensajes: [],
      },
    });
    const page = await service.list(me, {
      cursor: undefined,
      limit: undefined,
    });
    expect(page).toMatchObject({ kind: 'page', page: { nextCursor: null } });
    if (page.kind === 'page')
      expect(page.page.items).toEqual([
        (detail as { request: unknown }).request,
      ]);
  });

  it('un ID ajeno es 404 y nunca aparece en el listado ajeno', async () => {
    const me = await player();
    const other = await player('otra@example.invalid');
    const created = await create(me);
    if (created.kind !== 'created') throw new Error('sin alta');
    expect(await service.get(other, created.receipt.id)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(
      await service.addMessage(other, {
        caseId: created.receipt.id,
        message: 'Intento ajeno',
        key: randomUUID(),
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    expect(
      await service.list(other, { cursor: undefined, limit: undefined }),
    ).toEqual({ kind: 'page', page: { items: [], nextCursor: null } });
    const messages = await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.comunicaciones_privacidad',
    );
    expect(messages.rows[0].n).toBe(0);
  });

  describe('cursor del listado propio', () => {
    const ids = (r: Awaited<ReturnType<typeof service.list>>) =>
      r.kind === 'page' ? r.page.items.map((i) => i.id) : r;

    it('sin cursor: primera página normal', async () => {
      const me = await player();
      const a = await create(me);
      const b = await create(me);
      if (a.kind !== 'created' || b.kind !== 'created')
        throw new Error('sin alta');
      const page = await service.list(me, { cursor: undefined, limit: '1' });
      expect(ids(page)).toEqual([b.receipt.id]);
      expect(page).toMatchObject({
        page: { nextCursor: encodePrivacyCursor(b.receipt.id) },
      });
    });

    it('ancla propia válida con más solicitudes: página siguiente correcta', async () => {
      const me = await player();
      const a = await create(me);
      const b = await create(me);
      const c = await create(me);
      if (a.kind !== 'created' || b.kind !== 'created' || c.kind !== 'created')
        throw new Error('sin alta');
      const page = await service.list(me, {
        cursor: encodePrivacyCursor(c.receipt.id),
        limit: '1',
      });
      expect(ids(page)).toEqual([b.receipt.id]);
      expect(page).toMatchObject({
        page: { nextCursor: encodePrivacyCursor(b.receipt.id) },
      });
    });

    it('ancla propia válida al final: página vacía legítima', async () => {
      const me = await player();
      const a = await create(me);
      if (a.kind !== 'created') throw new Error('sin alta');
      expect(
        await service.list(me, {
          cursor: encodePrivacyCursor(a.receipt.id),
          limit: undefined,
        }),
      ).toEqual({ kind: 'page', page: { items: [], nextCursor: null } });
    });

    it('ancla inexistente: INVALID_CURSOR', async () => {
      const me = await player();
      await create(me);
      expect(
        await service.list(me, {
          cursor: encodePrivacyCursor(randomUUID()),
          limit: undefined,
        }),
      ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    });

    it('ancla de otra cuenta: el mismo error, sin datos del otro titular', async () => {
      const me = await player();
      const other = await player('otra@example.invalid');
      await create(me);
      const foreign = await create(other);
      if (foreign.kind !== 'created') throw new Error('sin alta');
      expect(
        await service.list(me, {
          cursor: encodePrivacyCursor(foreign.receipt.id),
          limit: undefined,
        }),
      ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    });
  });

  it('rectificación con nombres de campo internos y proyección del contrato', async () => {
    const me = await player();
    const created = await create(me, {
      type: 'RECTIFICACION',
      scope: 'DATOS_ESPECIFICOS',
      description: 'Corregir mi nombre y mi correo.',
      rectifications: [
        { field: 'NOMBRE', value: 'Ana María' },
        { field: 'CORREO', value: 'nuevo@example.invalid' },
      ],
      purposes: [],
    });
    if (created.kind !== 'created') throw new Error('sin alta');
    expect((await cases())[0].rectificaciones_solicitadas).toEqual([
      { campo: 'nombre', valor: 'Ana María' },
      { campo: 'correo', valor: 'nuevo@example.invalid' },
    ]);
    const detail = await service.get(me, created.receipt.id);
    expect(detail).toMatchObject({
      request: {
        rectificacionesSolicitadas: [
          { campo: 'NOMBRE', valor: 'Ana María' },
          { campo: 'CORREO', valor: 'nuevo@example.invalid' },
        ],
      },
    });
    // The basic profile keeps its value: the change waits for the case.
    const account = await h.operator.query(
      'SELECT nombre,correo_presentacion FROM criterika.cuentas WHERE id=$1',
      [PLAYER_ID],
    );
    expect(account.rows[0]).toEqual({
      nombre: 'Ana',
      correo_presentacion: 'jugador@example.invalid',
    });
  });

  it('replay con la misma clave, conflicto con otro cuerpo y dos envíos simultáneos crean uno', async () => {
    const me = await player();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      create(me, access, key),
      create(me, access, key),
    ]);
    expect([a.kind, b.kind]).toEqual(['created', 'created']);
    if (a.kind !== 'created' || b.kind !== 'created') return;
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.receipt).toEqual(b.receipt);
    expect(await create(me, cancellation, key)).toEqual({
      kind: 'rejected',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await cases()).toHaveLength(1);
  });

  it('finalidad desconocida y cancelación total pendiente no dejan efectos', async () => {
    const me = await player();
    expect(
      await create(me, {
        ...access,
        type: 'OPOSICION',
        purposes: ['cuenta', 'inexistente'],
      }),
    ).toEqual({ kind: 'rejected', code: 'VALIDATION_FAILED' });
    expect(await cases()).toHaveLength(0);
    const opposition = await create(me, {
      ...access,
      type: 'OPOSICION',
      purposes: ['cuenta'],
    });
    if (opposition.kind !== 'created') throw new Error('sin alta');
    expect(await service.get(me, opposition.receipt.id)).toMatchObject({
      request: { finalidadesSolicitadasIds: ['cuenta'] },
    });
    expect((await create(me, cancellation)).kind).toBe('created');
    expect(await create(me, cancellation)).toEqual({
      kind: 'rejected',
      code: 'PRIVACY_REQUEST_PENDING',
    });
    expect(await cases()).toHaveLength(2);
    const keys = await h.operator.query(
      "SELECT id FROM criterika.controles_idempotencia WHERE ruta_normalizada LIKE '/api/v1/me/privacy/%'",
    );
    expect(keys.rows).toHaveLength(2);
  });

  it('una sanción vigente no impide ejercer el derecho', async () => {
    const me = await player();
    await h.runner.run(
      { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
      (tx) =>
        tx.query(
          `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
           VALUES($1,$2,'BLOQUEO','Motivo privado ficticio',$3,now()-interval '1 hour',NULL)`,
          [randomUUID(), PLAYER_ID, ADMIN],
        ),
    );
    expect((await create(me)).kind).toBe('created');
  });

  it('mensajes en orden; un expediente cerrado no admite más', async () => {
    const me = await player();
    const created = await create(me);
    if (created.kind !== 'created') throw new Error('sin alta');
    const send = (message: string) =>
      service.addMessage(me, {
        caseId: created.receipt.id,
        message,
        key: randomUUID(),
        requestId: randomUUID(),
      });
    const first = await send('Primera aclaración');
    expect(first).toMatchObject({
      kind: 'created',
      replayed: false,
      message: { mensaje: 'Primera aclaración' },
    });
    await send('Segunda aclaración');
    const detail = await service.get(me, created.receipt.id);
    expect(
      (
        detail as { request: { mensajes: { mensaje: string }[] } }
      ).request.mensajes.map((m) => m.mensaje),
    ).toEqual(['Primera aclaración', 'Segunda aclaración']);
    const stored = await h.operator.query(
      'SELECT autor_tipo FROM criterika.comunicaciones_privacidad',
    );
    expect(stored.rows.map((r) => r.autor_tipo)).toEqual([
      'SOLICITANTE',
      'SOLICITANTE',
    ]);
    await h.asOperator([
      [
        "UPDATE criterika.solicitudes_privacidad SET estado='COMPLETADA',expira_informacion_personal_en=now()+interval '30 days' WHERE id=$1",
        [created.receipt.id],
      ],
    ]);
    expect(await send('Tarde')).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
    expect(await service.get(me, created.receipt.id)).toMatchObject({
      request: {
        estado: 'COMPLETADA',
        completadaEn: expect.stringMatching(/Z$/),
      },
    });
  });

  it('sesión revocada mientras espera el bloqueo de la cuenta: 401 y sin expediente', async () => {
    const me = await player();
    const holder = await h.operator.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
      );
      await holder.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [PLAYER_ID],
      );
      const pid = (await holder.query('SELECT pg_backend_pid() AS p')).rows[0]
        .p as number;
      const pending = create(me);
      for (;;) {
        const { rows } = await h.operator.query(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [pid],
        );
        if (rows[0].n > 0) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      await holder.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [me.sessionId],
      );
      await holder.query('COMMIT');
      expect(await pending).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect(await cases()).toHaveLength(0);
  });
});
