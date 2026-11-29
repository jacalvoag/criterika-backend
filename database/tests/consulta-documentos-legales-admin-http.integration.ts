import { createHmac, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AdminLegalCursorProtection } from '../../src/modules/legal/admin-legal-cursor.js';
import { AdminLegalQueryService } from '../../src/modules/legal/admin-legal-query.service.js';
import { PostgresAdminLegalReadRepository } from '../../src/modules/legal/repositories/admin-legal-read.repository.js';
import { AdminSessionVerifier } from '../../src/modules/security/admin-session-verifier.js';
import { AdminSessionsService } from '../../src/modules/security/admin-sessions.service.js';
import { authHarness } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ADMIN_ID = '00000000-0000-4000-8000-000000000002';
const SECRET = Buffer.alloc(32, 9);
const sessions = new AdminSessionsService(h.sessionRepo, h.signer);
const cursors = new AdminLegalCursorProtection(SECRET);
const repository = new PostgresAdminLegalReadRepository();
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
const doc = (n: number) =>
  '00000000-0000-4000-8000-' + String(n + 0x500).padStart(12, '0');
const rejected = (code: string) => ({ kind: 'rejected', code });

function build(
  options: {
    clock?: () => Date;
    afterAnchor?: () => Promise<void>;
    reads?: string[];
  } = {},
) {
  const runner = {
    runSnapshot: <T>(
      context: Parameters<typeof h.runner.runSnapshot>[0],
      work: (tx: PoolClient) => Promise<T>,
    ) =>
      h.runner.runSnapshot(context, (tx) => {
        // Solo para pruebas: confirma un cambio desde otra conexión justo después del ancla.
        const proxy = new Proxy(tx, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== 'query' || typeof value !== 'function')
              return typeof value === 'function' ? value.bind(target) : value;
            return async (...args: unknown[]) => {
              const result = await (
                value as (...a: unknown[]) => Promise<unknown>
              ).apply(target, args);
              if (
                typeof args[0] === 'string' &&
                args[0].startsWith(
                  'SELECT id FROM criterika.versiones_documentos_legales WHERE id=$1',
                )
              )
                await options.afterAnchor?.();
              return result;
            };
          },
        });
        return work(proxy);
      }),
  };
  return new AdminLegalQueryService({
    runner,
    sessions: h.access,
    legal: {
      list: (...args) => {
        options.reads?.push('list');
        return repository.list(...args);
      },
      get: (...args) => {
        options.reads?.push('get');
        return repository.get(...args);
      },
    },
    cursors,
    clock: options.clock,
  });
}

async function admin(accountId = ADMIN_ID) {
  const issued = await h.runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) => sessions.issueForAdmin(tx, accountId, new Date()),
  );
  const result = await verifier.verify(`Bearer ${issued.accessToken}`);
  if (!result.ok) throw new Error('sin sesión de administrador');
  return { issued, admin: result.admin };
}
const page = async (
  s: AdminLegalQueryService,
  a: Awaited<ReturnType<typeof admin>>['admin'],
  q: Record<string, unknown> = {},
) => {
  const r = await s.list(a, q, randomUUID());
  if (r.kind !== 'page') throw new Error(JSON.stringify(r));
  return r.page;
};
const sha = (text: string) => `sha256(convert_to(${text},'UTF8'))`;
/** Documentos ficticios; las fechas son fijas y los identificadores crecientes. */
const insertDraft = (
  n: number,
  tipo: 'TERMINOS' | 'AVISO_PRIVACIDAD',
  markdown = `Borrador ficticio ${n}`,
) =>
  `INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion)
    VALUES('${doc(n)}','${tipo}','borrador-${n}',$$${markdown}$$,'EDITORIAL',false);`;
const insertPublished = (
  n: number,
  tipo: 'TERMINOS' | 'AVISO_PRIVACIDAD',
  vigente: boolean,
  markdown = `Publicado ficticio ${n}`,
) =>
  `INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion,sha256,publicada_en,es_vigente,version_recurso)
    VALUES('${doc(n)}','${tipo}','publicado-${n}',$$${markdown}$$,'CONTRACTUAL',true,${sha(`$$${markdown}$$`)},'2026-0${(n % 8) + 1}-15T10:00:00Z',${vigente},${n + 1});`;
const maintenance = (sql: string) =>
  h.operator.query(
    `BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios de documentos legales.'); ${sql}; COMMIT;`,
  );
const documentCount = async () =>
  (
    await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.versiones_documentos_legales',
    )
  ).rows[0].n as number;
const snapshot = async () =>
  Promise.all(
    [
      'versiones_documentos_legales',
      'documento_finalidades',
      'finalidades',
      'aceptaciones_legales',
      'eventos_auditoria',
      'sesiones',
      'cuentas',
      'estados_tareas',
    ].map(
      async (t) =>
        (await h.operator.query(`SELECT * FROM criterika."${t}" ORDER BY 1`))
          .rows,
    ),
  );
const UNICODE = '# Título 😀\r\n\r\n  é con espacios  \t\n\n';

beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
  // El fixture ya trae dos versiones vigentes (ids ...0101 y ...0102).
  await maintenance(`
    INSERT INTO criterika.finalidades(codigo,descripcion_base,necesaria) VALUES ('analitica_basica','Finalidad ficticia B',true),('ayuda','Finalidad ficticia C',true);
    ${insertDraft(1, 'TERMINOS')}
    ${insertPublished(2, 'TERMINOS', false, UNICODE)}
    ${insertDraft(3, 'AVISO_PRIVACIDAD')}
    ${insertPublished(4, 'AVISO_PRIVACIDAD', false)}
    INSERT INTO criterika.documento_finalidades(documento_version_id,finalidad_codigo,descripcion_presentada) VALUES
      ('${doc(1)}','ayuda','  Descripción  Ñ 😀  '),('${doc(1)}','analitica_basica','Beta ficticia'),('${doc(1)}','cuenta','Cuenta ficticia')`);
});
afterAll(() => h.close());

describe('consulta administrativa de documentos legales con PostgreSQL', () => {
  it('mezcla borradores, históricos y vigentes en orden de identificador, con la proyección exacta', async () => {
    const { admin: a } = await admin();
    const items = (await page(build(), a)).items;
    const ids = items.map((i) => i.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toEqual(
      expect.arrayContaining([doc(1), doc(2), doc(3), doc(4)]),
    );
    expect(ids).toHaveLength(6);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        'contenidoMarkdown',
        'finalidades',
        'id',
        'publicadoEn',
        'sha256',
        'tipo',
        'tipoCambio',
        'version',
        'versionRecurso',
      ]);
      expect(typeof item.versionRecurso).toBe('number');
    }
    const draft = items.find((i) => i.id === doc(1))!;
    expect(draft).toMatchObject({ publicadoEn: null, sha256: null });
    const historical = items.find((i) => i.id === doc(2))!;
    expect(historical.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(historical.publicadoEn).toMatch(/Z$/);
    expect(historical.versionRecurso).toBe(3);
    expect(JSON.stringify(items)).not.toMatch(/requiereAceptacion|vigente/);
  });

  it('finalidades por código con colación C y descripciones sin tocar; Markdown Unicode idéntico', async () => {
    const { admin: a } = await admin();
    const draft = (await page(build(), a)).items.find((i) => i.id === doc(1))!;
    expect(draft.finalidades).toEqual([
      { id: 'analitica_basica', descripcion: 'Beta ficticia', necesaria: true },
      { id: 'ayuda', descripcion: '  Descripción  Ñ 😀  ', necesaria: true },
      { id: 'cuenta', descripcion: 'Cuenta ficticia', necesaria: true },
    ]);
    const detail = await build().get(a, doc(2), randomUUID());
    if (detail.kind !== 'document') throw new Error('sin documento');
    expect(detail.document.contenidoMarkdown).toBe(UNICODE);
  });

  it('el detalle coincide con el elemento del listado y no exige pareja vigente', async () => {
    const { admin: a } = await admin();
    const s = build();
    const items = (await page(s, a)).items;
    for (const item of items) {
      const r = await s.get(a, item.id, randomUUID());
      expect(r).toEqual({ kind: 'document', document: item });
    }
    await maintenance(
      'SET LOCAL session_replication_role=replica; UPDATE criterika.versiones_documentos_legales SET es_vigente=false',
    );
    expect((await page(s, a)).items).toHaveLength(6);
    expect(await s.get(a, randomUUID(), randomUUID())).toEqual(
      rejected('RESOURCE_NOT_FOUND'),
    );
  });

  it('catálogo vacío: items [] y nextCursor null', async () => {
    const { admin: a } = await admin();
    await h.operator.query(
      'TRUNCATE criterika.documento_finalidades,criterika.versiones_documentos_legales CASCADE',
    );
    expect(await page(build(), a)).toEqual({ items: [], nextCursor: null });
  });

  it('paginación sin duplicados ni pérdidas con datos estables y tamaños distintos', async () => {
    const { admin: a } = await admin();
    const s = build();
    const all = (await page(s, a)).items.map((i) => i.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    let limit = '4';
    for (let i = 0; i < 10; i++) {
      const r = await page(s, a, { limit, ...(cursor ? { cursor } : {}) });
      seen.push(...r.items.map((x) => x.id));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
      limit = '1';
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(all.length);
    expect((await page(s, a, { limit: '6' })).nextCursor).toBeNull();
  });

  it('cursor propio válido; ancla inexistente, de otro administrador, de otro dominio o con campos extra: INVALID_CURSOR', async () => {
    const { admin: a } = await admin();
    const { admin: b } = await admin(OTHER_ADMIN_ID);
    const s = build();
    const first = await page(s, a, { limit: '2' });
    const cursor = first.nextCursor!;
    const invalid = rejected('INVALID_CURSOR');
    expect((await page(s, a, { cursor })).items.length).toBeGreaterThan(0);
    expect(await s.list(b, { cursor }, randomUUID())).toEqual(invalid);
    const missing = cursors.encode(
      { documentId: randomUUID() },
      { accountId: ADMIN_ID },
    );
    expect(await s.list(a, { cursor: missing }, randomUUID())).toEqual(invalid);
    const sign = (domain: string, payload: unknown, who = ADMIN_ID) => {
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const mac = createHmac('sha256', SECRET)
        .update(domain)
        .update(body)
        .update('\0')
        .update(JSON.stringify([who]))
        .digest()
        .toString('base64url');
      return `${body}.${mac}`;
    };
    const own = 'criterika:admin-legal-cursor:v1\0';
    const valid = { v: 1, t: doc(1) };
    expect((await page(s, a, { cursor: sign(own, valid) })).items.length).toBe(
      3,
    );
    for (const forged of [
      sign(own, { ...valid, extra: 1 }),
      sign(own, { v: 2, t: doc(1) }),
      sign('criterika:audit-cursor:v1\0', valid),
      sign('criterika:learning-path-cursor:v1\0', valid),
      sign(own, valid, OTHER_ADMIN_ID),
    ])
      expect(await s.list(a, { cursor: forged }, randomUUID())).toEqual(
        invalid,
      );
  });

  it('un cambio confirmado entre el ancla y la página no altera la instantánea de la solicitud', async () => {
    const { admin: a } = await admin();
    const first = await page(build(), a, { limit: '2' });
    let fired = 0;
    const s = build({
      afterAnchor: async () => {
        fired++;
        await maintenance(`
          ${insertDraft(5, 'TERMINOS', 'Documento creado durante la lectura')}
          UPDATE criterika.versiones_documentos_legales SET contenido_markdown='Contenido editado durante la lectura',version_recurso=version_recurso+1 WHERE id='${doc(3)}'`);
      },
    });
    const during = await page(s, a, { limit: '20', cursor: first.nextCursor! });
    expect(fired).toBe(1);
    expect(during.items.map((i) => i.id)).not.toContain(doc(5));
    const old = during.items.find((i) => i.id === doc(3))!;
    expect(old.contenidoMarkdown).toBe('Borrador ficticio 3');
    expect(old.versionRecurso).toBe(1);
    const after = await page(build(), a, { limit: '20' });
    expect(after.items.map((i) => i.id)).toContain(doc(5));
    expect(after.items.find((i) => i.id === doc(3))!).toMatchObject({
      contenidoMarkdown: 'Contenido editado durante la lectura',
      versionRecurso: 2,
    });
  });

  it('sesión revocada, vencida o cuenta deshabilitada antes de leer: 401', async () => {
    const reads: string[] = [];
    const auth = rejected('AUTHENTICATION_REQUIRED');
    const { admin: a, issued } = await admin();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [issued.sessionId],
      ],
    ]);
    const s = build({ reads });
    expect(await s.list(a, {}, randomUUID())).toEqual(auth);
    expect(await s.get(a, doc(1), randomUUID())).toEqual(auth);
    const second = await admin();
    const late = build({
      reads,
      clock: () => new Date(Date.now() + 9 * 3600 * 1000),
    });
    expect(await late.list(second.admin, {}, randomUUID())).toEqual(auth);
    const third = await admin(OTHER_ADMIN_ID);
    await h.operator.query(
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [OTHER_ADMIN_ID],
    );
    expect(await s.list(third.admin, {}, randomUUID())).toEqual(auth);
    expect(reads).toEqual([]);
  });

  describe('esperas reales por el bloqueo de la cuenta', () => {
    async function holdLock<T>(
      lockSql: string,
      lockParams: unknown[],
      during: (
        blocker: PoolClient,
        pending: () => Promise<unknown>,
      ) => Promise<T>,
      start: () => Promise<unknown>,
    ) {
      const blocker = await h.operator.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
        );
        await blocker.query(lockSql, lockParams);
        const pid = (await blocker.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid as number;
        const promise = start();
        const deadline = Date.now() + 5000;
        for (;;) {
          const { rows } = await h.operator.query(
            'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
            [pid],
          );
          if (rows[0].n > 0) break;
          if (Date.now() > deadline) throw new Error('sin espera de bloqueo');
          await new Promise((r) => setTimeout(r, 25));
        }
        return await during(blocker, () => promise);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
      }
    }
    const holdAccountLock = <T>(
      during: (
        blocker: PoolClient,
        pending: () => Promise<unknown>,
      ) => Promise<T>,
      start: () => Promise<unknown>,
    ) =>
      holdLock(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR NO KEY UPDATE',
        [ADMIN_ID],
        during,
        start,
      );
    const holdSessionLock = <T>(
      sessionId: string,
      during: (
        blocker: PoolClient,
        pending: () => Promise<unknown>,
      ) => Promise<T>,
      start: () => Promise<unknown>,
    ) =>
      holdLock(
        'SELECT id FROM criterika.sesiones WHERE id=$1 FOR UPDATE',
        [sessionId],
        during,
        start,
      );

    it.each([
      ['listado', 'list'],
      ['detalle', 'get'],
    ] as const)(
      'vencimiento durante la espera de la sesión: %s no devuelve documentos ni deja efectos',
      async (_n, kind) => {
        const { admin: a, issued } = await admin();
        let current = new Date();
        const reads: string[] = [];
        const s = build({ reads, clock: () => current });
        const before = await snapshot();
        await holdSessionLock(
          issued.sessionId,
          async (blocker, pending) => {
            current = new Date(issued.sessionExpiresAt.getTime() + 1000);
            await blocker.query('COMMIT');
            expect(await pending()).toEqual(
              rejected('AUTHENTICATION_REQUIRED'),
            );
          },
          () =>
            kind === 'list'
              ? s.list(a, {}, randomUUID())
              : s.get(a, doc(1), randomUUID()),
        );
        expect(reads).toEqual([]);
        expect(await snapshot()).toEqual(before);
      },
    );

    it.each([
      ['listado', 'list'],
      ['detalle', 'get'],
    ] as const)(
      'control positivo: misma espera de sesión con reloj vigente y sin cambios permite %s',
      async (_n, kind) => {
        const { admin: a, issued } = await admin();
        const reads: string[] = [];
        const s = build({ reads });
        await holdSessionLock(
          issued.sessionId,
          async (blocker, pending) => {
            await blocker.query('COMMIT');
            expect((await pending()) as { kind: string }).toMatchObject({
              kind: kind === 'list' ? 'page' : 'document',
            });
          },
          () =>
            kind === 'list'
              ? s.list(a, {}, randomUUID())
              : s.get(a, doc(1), randomUUID()),
        );
        expect(reads).toEqual([kind]);
      },
    );

    it.each([
      ['listado', 'list'],
      ['detalle', 'get'],
    ] as const)(
      'vencimiento durante la espera: %s no devuelve documentos ni deja efectos',
      async (_n, kind) => {
        const { admin: a, issued } = await admin();
        let current = new Date();
        const reads: string[] = [];
        const s = build({ reads, clock: () => current });
        const before = await snapshot();
        await holdAccountLock(
          async (blocker, pending) => {
            // La sesión no se revoca ni se modifica: solo avanza el reloj.
            current = new Date(issued.sessionExpiresAt.getTime() + 1000);
            await blocker.query('COMMIT');
            expect(await pending()).toEqual(
              rejected('AUTHENTICATION_REQUIRED'),
            );
          },
          () =>
            kind === 'list'
              ? s.list(a, {}, randomUUID())
              : s.get(a, doc(1), randomUUID()),
        );
        expect(reads).toEqual([]);
        expect(await snapshot()).toEqual(before);
      },
    );

    it('revocación confirmada durante la espera: se detecta y se responde 401 sin documentos', async () => {
      const { admin: a, issued } = await admin();
      const reads: string[] = [];
      const s = build({ reads });
      await holdAccountLock(
        async (blocker, pending) => {
          await blocker.query(
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [issued.sessionId],
          );
          await blocker.query('COMMIT');
          expect(await pending()).toEqual(rejected('AUTHENTICATION_REQUIRED'));
        },
        () => s.list(a, {}, randomUUID()),
      );
      expect(reads).toEqual([]);
    });

    it('un cambio de la cuenta durante la espera provoca un reintento y se evalúa con datos nuevos', async () => {
      const { admin: a } = await admin();
      const s = build();
      await holdAccountLock(
        async (blocker, pending) => {
          await blocker.query(
            "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
            [ADMIN_ID],
          );
          await blocker.query('COMMIT');
          expect(await pending()).toEqual(rejected('AUTHENTICATION_REQUIRED'));
        },
        () => s.list(a, {}, randomUUID()),
      );
    });

    it('sin cambios, soltar el bloqueo permite leer con la instantánea de la solicitud', async () => {
      const { admin: a } = await admin();
      const s = build();
      await holdAccountLock(
        async (blocker, pending) => {
          await blocker.query('COMMIT');
          const r = (await pending()) as { kind: string };
          expect(r.kind).toBe('page');
        },
        () => s.list(a, {}, randomUUID()),
      );
    });
  });

  it('leer no modifica documentos, finalidades, aceptaciones, auditoría, sesiones ni estados de tareas', async () => {
    const { admin: a } = await admin();
    const s = build();
    const before = await snapshot();
    const count = await documentCount();
    await page(s, a, { limit: '2' });
    await s.get(a, doc(2), randomUUID());
    await s.get(a, randomUUID(), randomUUID());
    expect(await snapshot()).toEqual(before);
    expect(await documentCount()).toBe(count);
  });
});
