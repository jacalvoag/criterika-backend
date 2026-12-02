import { randomUUID } from 'node:crypto';
import { AdminSessionsService } from '../../src/modules/security/admin-sessions.service.js';
import { AdminSessionVerifier } from '../../src/modules/security/admin-session-verifier.js';
import { AuditCursorProtection } from '../../src/modules/audit/audit-cursor.js';
import { AuditQueryService } from '../../src/modules/audit/audit-query.service.js';
import { PostgresAuditReadRepository } from '../../src/modules/audit/repositories/audit-read.repository.js';
import { authHarness, PLAYER_ID } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ADMIN_ID = '00000000-0000-4000-8000-000000000002';
const sessions = new AdminSessionsService(h.sessionRepo, h.signer);
const cursors = new AuditCursorProtection(Buffer.alloc(32, 9));
const service = (clock?: () => Date) =>
  new AuditQueryService({
    runner: h.runner,
    sessions: h.access,
    audit: new PostgresAuditReadRepository(),
    cursors,
    clock,
  });
const verifier = new AdminSessionVerifier(
  {
    publicKey: h.signer.publicKey,
    issuer: 'criterika-api',
    audience: 'criterika-admin',
    keyId: 'player-v1',
  },
  h.runner,
  h.access,
);
const evId = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

async function admin(accountId = ADMIN_ID) {
  const issued = await h.runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) => sessions.issueForAdmin(tx, accountId, new Date()),
  );
  const result = await verifier.verify(`Bearer ${issued.accessToken}`);
  if (!result.ok) throw new Error('sin sesión de administrador');
  return { issued, admin: result.admin };
}
const insert = (
  n: number,
  actor: 'JUGADOR' | 'ADMINISTRADOR' | 'SISTEMA' | 'MANTENIMIENTO',
  at: string,
  extra: { accion?: string; admin?: string | null } = {},
) =>
  h.asOperator([
    [
      `INSERT INTO criterika.eventos_auditoria
        (id,actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,ocurrido_en,request_id,resultado,expira_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,gen_random_uuid(),'CONFIRMADO',$7::timestamptz+interval '10 days')`,
      [
        evId(n),
        actor,
        actor === 'ADMINISTRADOR' ? (extra.admin ?? ADMIN_ID) : null,
        extra.accion ?? (actor === 'JUGADOR' ? 'UPDATE' : 'PRUEBA_HTTP'),
        actor === 'JUGADOR' ? 'cuentas' : 'PRUEBA',
        actor === 'JUGADOR' ? PLAYER_ID : null,
        at,
      ],
    ],
  ]);
const auditCount = async () =>
  (
    await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
    )
  ).rows[0].n as number;
const now = () => new Date().toISOString();
const day = (back: number, rest: string) =>
  new Date(Date.now() - back * 86400000).toISOString().slice(0, 10) +
  'T' +
  rest;

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

describe('consulta administrativa de auditoría con PostgreSQL', () => {
  it('lista vacía y lista con los cuatro tipos de actor, sin datos sensibles', async () => {
    const { admin: a } = await admin();
    const s = service();
    const empty = await s.list(a, { accion: 'PRUEBA_HTTP' }, randomUUID());
    expect(empty).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
    const base = Date.now() - 60000;
    const at = (i: number) => new Date(base + i * 1000).toISOString();
    await insert(1, 'JUGADOR', at(1));
    await insert(2, 'ADMINISTRADOR', at(2));
    await insert(3, 'SISTEMA', at(3));
    await insert(4, 'MANTENIMIENTO', at(4));
    const r = await s.list(a, {}, randomUUID());
    if (r.kind !== 'page') throw new Error('page');
    const mine = [evId(1), evId(2), evId(3), evId(4)];
    const items = r.page.items.filter((i) => mine.includes(i.id));
    expect(items.map((i) => i.actorTipo)).toEqual([
      'MANTENIMIENTO',
      'SISTEMA',
      'ADMINISTRADOR',
      'JUGADOR',
    ]);
    const player = items.find((i) => i.actorTipo === 'JUGADOR')!;
    expect(player.administradorId).toBeNull();
    expect(
      items.find((i) => i.actorTipo === 'ADMINISTRADOR')!.administradorId,
    ).toBe(ADMIN_ID);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'accion',
          'actorTipo',
          'administradorId',
          'administradorNombre',
          'cambios',
          'expiraEn',
          'id',
          'motivo',
          'ocurridoEn',
          'recursoId',
          'recursoTipo',
          'requestId',
          'resultado',
        ].sort(),
      );
      expect(JSON.stringify(item)).not.toMatch(
        /ip|correo|contrasena|token/i.source === ''
          ? /$^/
          : /"(ip|correo|contrasena|token)"/,
      );
    }
  });

  it('consulta el nombre actual del autor y conserva los actores sin administrador', async () => {
    const { admin: reader } = await admin();
    await h.asOperator([
      [
        'UPDATE criterika.cuentas SET nombre=$1, apellidos=$2 WHERE id=$3',
        ['María', 'Prueba', OTHER_ADMIN_ID],
      ],
    ]);
    await insert(1, 'ADMINISTRADOR', now(), { admin: OTHER_ADMIN_ID });
    await insert(2, 'SISTEMA', now());
    const s = service();
    const page = await s.list(
      reader,
      { administradorId: OTHER_ADMIN_ID },
      randomUUID(),
    );
    if (page.kind !== 'page') throw new Error('page');
    expect(page.page.items[0]).toMatchObject({
      administradorId: OTHER_ADMIN_ID,
      administradorNombre: 'María Prueba',
    });
    const detail = await s.get(reader, evId(1), randomUUID());
    if (detail.kind !== 'event') throw new Error('event');
    expect(detail.event.administradorNombre).toBe('María Prueba');
    const system = await s.get(reader, evId(2), randomUUID());
    if (system.kind !== 'event') throw new Error('event');
    expect(system.event.administradorNombre).toBeNull();
  });

  it('filtra por administrador y por rango y accion', async () => {
    const { admin: a } = await admin();
    const s = service();
    await insert(1, 'ADMINISTRADOR', day(3, '10:00:00.000001Z'));
    await insert(2, 'ADMINISTRADOR', day(2, '10:00:00Z'), {
      admin: OTHER_ADMIN_ID,
    });
    await insert(3, 'SISTEMA', day(1, '10:00:00Z'));
    const ids = async (q: Record<string, unknown>) => {
      const r = await s.list(a, q, randomUUID());
      if (r.kind !== 'page') throw new Error(JSON.stringify(r));
      return r.page.items.map((i) => i.id);
    };
    expect(await ids({ administradorId: ADMIN_ID })).toEqual([evId(1)]);
    expect(await ids({ administradorId: OTHER_ADMIN_ID })).toEqual([evId(2)]);
    expect(
      await ids({
        desde: day(2, '00:00:00Z'),
        hasta: day(1, '10:00:00Z'),
      }),
    ).toEqual([evId(3), evId(2)]);
    expect(
      await ids({
        desde: day(3, '10:00:00.000002Z'),
        hasta: day(3, '23:59:59Z'),
      }),
    ).toEqual([]);
    expect(
      await ids({
        desde: day(3, '10:00:00.000001Z'),
        hasta: day(3, '10:00:00.000001Z'),
      }),
    ).toEqual([evId(1)]);
    expect(
      await ids({
        accion: 'PRUEBA_HTTP',
        recursoTipo: 'PRUEBA',
        administradorId: ADMIN_ID,
      }),
    ).toEqual([evId(1)]);
    expect(await ids({ accion: "x' OR true; --" })).toEqual([]);
  });

  it('detalle existente, de jugador, inexistente y vencido', async () => {
    const { admin: a } = await admin();
    const s = service();
    await insert(1, 'JUGADOR', now());
    await h.asOperator([
      [
        `INSERT INTO criterika.eventos_auditoria
          (id,actor_tipo,accion,recurso_tipo,ocurrido_en,request_id,resultado,expira_en)
         VALUES ($1,'SISTEMA','PRUEBA_HTTP','PRUEBA',now()-interval '2 days',gen_random_uuid(),'CONFIRMADO',now()-interval '1 day')`,
        [evId(2)],
      ],
    ]);
    const ok = await s.get(a, evId(1), randomUUID());
    if (ok.kind !== 'event') throw new Error('event');
    expect(ok.event).toMatchObject({
      actorTipo: 'JUGADOR',
      administradorId: null,
      recursoId: PLAYER_ID,
    });
    const missing = await s.get(a, randomUUID(), randomUUID());
    const expired = await s.get(a, evId(2), randomUUID());
    expect(missing).toEqual({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    expect(expired).toEqual(missing);
  });

  it('paginación estable con microsegundos, empates exactos e inserciones entre páginas', async () => {
    const { admin: a } = await admin();
    const s = service();
    const t = new Date(Date.now() - 3600000).toISOString().slice(0, 19);
    await insert(1, 'SISTEMA', `${t}.000001Z`);
    await insert(2, 'SISTEMA', `${t}.000002Z`);
    await insert(3, 'SISTEMA', `${t}.000002Z`);
    await insert(4, 'SISTEMA', `${t}.000003Z`);
    const q = { accion: 'PRUEBA_HTTP', limit: '2' };
    const first = await s.list(a, q, randomUUID());
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('p1');
    expect(first.page.items.map((i) => i.id)).toEqual([evId(4), evId(3)]);
    // Inserted between pages, newer than the cursor position: must not shift page 2.
    await insert(5, 'SISTEMA', now());
    const second = await s.list(
      a,
      { ...q, cursor: first.page.nextCursor },
      randomUUID(),
    );
    if (second.kind !== 'page') throw new Error('p2');
    expect(second.page.items.map((i) => i.id)).toEqual([evId(2), evId(1)]);
    expect(second.page.nextCursor).toBeNull();
  });

  it('cursor de otra cuenta o de otros filtros se rechaza', async () => {
    const { admin: a } = await admin();
    const { admin: b } = await admin(OTHER_ADMIN_ID);
    const s = service();
    for (let n = 1; n <= 3; n++)
      await insert(n, 'SISTEMA', new Date(Date.now() - n * 1000).toISOString());
    const first = await s.list(
      a,
      { accion: 'PRUEBA_HTTP', limit: '1' },
      randomUUID(),
    );
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('p1');
    const cursor = first.page.nextCursor;
    expect(
      await s.list(
        b,
        { accion: 'PRUEBA_HTTP', limit: '1', cursor },
        randomUUID(),
      ),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(
      await s.list(a, { accion: 'OTRA', limit: '1', cursor }, randomUUID()),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
  });

  it('sesión revocada, vencida o cuenta deshabilitada antes de leer: 401', async () => {
    const { admin: a, issued } = await admin();
    const s = service();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [issued.sessionId],
      ],
    ]);
    expect(await s.list(a, {}, randomUUID())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(await s.get(a, randomUUID(), randomUUID())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const second = await admin();
    const late = service(() => new Date(Date.now() + 9 * 3600 * 1000));
    expect(await late.list(second.admin, {}, randomUUID())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const third = await admin(OTHER_ADMIN_ID);
    await h.operator.query(
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [OTHER_ADMIN_ID],
    );
    expect(await s.list(third.admin, {}, randomUUID())).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it('revocación concurrente durante la espera del bloqueo de cuenta: se revalida con instante nuevo', async () => {
    const { admin: a, issued } = await admin();
    const s = service();
    const blocker = await h.operator.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
      );
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR NO KEY UPDATE',
        [ADMIN_ID],
      );
      const pending = s.list(a, {}, randomUUID());
      await new Promise((r) => setTimeout(r, 300));
      await blocker.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [issued.sessionId],
      );
      await blocker.query('COMMIT');
      expect(await pending).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  describe.each([
    ['listado', 'list'],
    ['detalle', 'get'],
  ] as const)('vencimiento durante la espera del bloqueo: %s', (_n, kind) => {
    it('el reloj se lee después del bloqueo y no se consultan eventos', async () => {
      const { admin: a, issued } = await admin();
      let current = new Date();
      const real = new PostgresAuditReadRepository();
      const reads: string[] = [];
      const s = new AuditQueryService({
        runner: h.runner,
        sessions: h.access,
        audit: {
          list: (...args) => {
            reads.push('list');
            return real.list(...args);
          },
          get: (...args) => {
            reads.push('get');
            return real.get(...args);
          },
        },
        cursors,
        clock: () => current,
      });
      const blocker = await h.operator.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
        );
        await blocker.query(
          'SELECT id FROM criterika.cuentas WHERE id=$1 FOR NO KEY UPDATE',
          [ADMIN_ID],
        );
        const pending =
          kind === 'list'
            ? s.list(a, {}, randomUUID())
            : s.get(a, randomUUID(), randomUUID());
        // Espera observable: otra conexión queda sin conceder el bloqueo.
        const deadline = Date.now() + 5000;
        for (;;) {
          const { rows } = await h.operator.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()",
          );
          if (rows[0].n > 0) break;
          if (Date.now() > deadline) throw new Error('sin espera de bloqueo');
          await new Promise((r) => setTimeout(r, 25));
        }
        // La sesión no se revoca ni se modifica: solo avanza el reloj.
        current = new Date(issued.sessionExpiresAt.getTime() + 1000);
        await blocker.query('COMMIT');
        expect(await pending).toEqual({
          kind: 'rejected',
          code: 'AUTHENTICATION_REQUIRED',
        });
        expect(reads).toEqual([]);
        const row = await h.operator.query(
          'SELECT revocada_en FROM criterika.sesiones WHERE id=$1',
          [issued.sessionId],
        );
        expect(row.rows[0].revocada_en).toBeNull();
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
      }
    });
  });

  it('leer no escribe ni genera eventos de auditoría', async () => {
    const { admin: a } = await admin();
    const s = service();
    await insert(1, 'SISTEMA', now());
    const before = await auditCount();
    await s.list(a, {}, randomUUID());
    await s.get(a, evId(1), randomUUID());
    expect(await auditCount()).toBe(before);
  });

  it('el rol de la aplicación no puede escribir eventos de auditoría libremente', async () => {
    await expect(
      h.pool.query(
        `INSERT INTO criterika.eventos_auditoria
         (id,actor_tipo,accion,recurso_tipo,ocurrido_en,request_id,resultado,expira_en)
         VALUES (gen_random_uuid(),'SISTEMA','X','Y',now(),gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')`,
      ),
    ).rejects.toThrow();
  });
});
