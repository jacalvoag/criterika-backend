import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { DictionaryCursorProtection } from '../../src/modules/dictionary/dictionary-cursor.js';
import { DictionaryQueryService } from '../../src/modules/dictionary/dictionary-query.service.js';
import { PostgresDictionaryReadRepository } from '../../src/modules/dictionary/repositories/dictionary-read.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const term = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const management = new PostgresSessionManagementRepository();
const real = new PostgresDictionaryReadRepository();
const cursors = new DictionaryCursorProtection(Buffer.alloc(32, 8));
const rejected = (code: string) => ({ kind: 'rejected', code });
const NOT_FOUND = rejected('RESOURCE_NOT_FOUND');
const FUTURE = new Date(Date.now() + 3650 * 86400000);

function build(
  options: {
    clock?: () => Date;
    afterAnchor?: () => Promise<void>;
    reads?: string[];
  } = {},
) {
  const runner = {
    read: <T>(work: (tx: PoolClient) => Promise<T>) =>
      h.runner.read((tx) => {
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
                args[0].includes('"nombreOrden"')
              )
                await options.afterAnchor?.();
              return result;
            };
          },
        });
        return work(proxy);
      }),
  };
  return new DictionaryQueryService({
    runner,
    management,
    dictionary: {
      list: (...args) => {
        options.reads?.push('list');
        return real.list(...args);
      },
      get: (...args) => {
        options.reads?.push('get');
        return real.get(...args);
      },
    },
    cursors,
    clock: options.clock,
  });
}

async function player(accountId = PLAYER) {
  const issued = await h.runner.run(
    { tipo: 'JUGADOR', actorId: accountId, requestId: randomUUID() },
    (tx) => h.playerSessions.issueForNewPlayer(tx, accountId, new Date()),
  );
  const result = await h.verifier.verify(`Bearer ${issued.accessToken}`);
  if (!result.ok) throw new Error('sin sesión de jugador');
  return result.player;
}
const maintenance = (sql: string, params: unknown[] = []) =>
  h.operator.query(
    `BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios de consulta de diccionario.'); ${sql}; COMMIT;`,
    params.length ? params : undefined,
  );
const ids = (r: unknown) => {
  const page = r as { kind: string; page: { items: { id: string }[] } };
  if (page.kind !== 'page') throw new Error(JSON.stringify(r));
  return page.page.items.map((i) => i.id);
};
const tables = [
  'terminos_desbloqueados',
  'estados_jugador',
  'sesiones',
  'aceptaciones_legales',
  'eventos_auditoria',
  'cuentas',
  'terminos',
];
const snapshot = async () =>
  Promise.all(
    tables.map(
      async (t) =>
        (await h.operator.query(`SELECT * FROM criterika."${t}" ORDER BY 1`))
          .rows,
    ),
  );

beforeAll(() => h.prepare());
beforeEach(async () => {
  const { rows } = await h.operator.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
  );
  if (rows.length !== 53)
    throw new Error('Preparar la base desechable con migración 0001.');
  await h.operator.query(
    'TRUNCATE ' +
      rows
        .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
        .join(',') +
      ' CASCADE',
  );
  await h.operator.query(
    readFileSync(
      new URL('../fixtures/01_flujo_jugable.sql', import.meta.url),
      'utf8',
    ),
  );
  await h.operator.query(
    readFileSync(
      new URL('../fixtures/02_registro.sql', import.meta.url),
      'utf8',
    ).replace(
      /INSERT INTO criterika.cuentas[\s\S]*?FROM generate_series\(1,3\) n;/,
      '',
    ),
  );
  await maintenance(`
    UPDATE criterika.terminos SET nombre_publicado=CASE WHEN id='${term(4001)}' THEN 'Alfa' ELSE 'Beta' END;
    INSERT INTO criterika.terminos(id,nombre_borrador,categoria_borrador,definicion_borrador,ejemplo_borrador,nombre_publicado,categoria_publicada,definicion_publicada,ejemplo_publicado,estado)
    VALUES ('${term(5001)}','Borrador privado','Privada','Definición privada','Ejemplo privado','Beta','Ética','Definición de Beta','Ejemplo de Beta','PUBLICADO'),
      ('${term(5002)}','Borrador privado','Privada','Definición privada','Ejemplo privado','Porcentaje % y guion _','Operación','Definición publicada','Ejemplo publicado','PUBLICADO'),
      ('${term(5003)}','Borrador privado','Privada','Definición privada','Ejemplo privado','Ámbito jurídico','Legislación','Definición publicada','Ejemplo publicado','PUBLICADO'),
      ('${term(5004)}','Término secreto','Privada','Definición secreta','Ejemplo secreto',NULL,NULL,NULL,NULL,'BORRADOR');
    INSERT INTO criterika.terminos_desbloqueados(jugador_id,termino_id,aprobacion_origen_id)
      SELECT '${PLAYER}',id,'00000000-0000-4000-8000-000000008001'
      FROM criterika.terminos WHERE estado='PUBLICADO'`);
});
afterAll(() => h.close());

describe('diccionario del jugador con PostgreSQL', () => {
  it('lista y detalle solo de lo adquirido, con proyección exacta', async () => {
    const p = await player();
    const s = build();
    const r = await s.list(p, {});
    expect(ids(r)).toHaveLength(5);
    if (r.kind !== 'page') throw new Error('page');
    expect(Object.keys(r.page.items[0]).sort()).toEqual(
      [
        'categoria',
        'definicion',
        'ejemplo',
        'fuenteUrl',
        'id',
        'nombre',
      ].sort(),
    );
    expect(JSON.stringify(r)).not.toMatch(/privad|secret/i);
    expect(await s.get(p, term(5001))).toMatchObject({
      kind: 'term',
      term: { id: term(5001), nombre: 'Beta', fuenteUrl: null },
    });
    const none = await player(OTHER);
    expect(await s.list(none, {})).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: null },
    });
  });

  it('término ajeno, no adquirido, borrador e inexistente: el mismo 404', async () => {
    const owner = await player();
    const other = await player(OTHER);
    const s = build();
    expect(await s.get(other, term(5001))).toEqual(NOT_FOUND);
    expect(await s.get(owner, term(5004))).toEqual(NOT_FOUND);
    expect(await s.get(owner, term(9999))).toEqual(NOT_FOUND);
    expect(await s.get(owner, randomUUID())).toEqual(NOT_FOUND);
  });

  it('deshabilitar conserva la adquisición, la corrección publicada se refleja y el borrador no', async () => {
    const p = await player();
    const s = build();
    await maintenance(
      `UPDATE criterika.terminos SET estado='DESHABILITADO' WHERE id='${term(5001)}'`,
    );
    expect(await s.get(p, term(5001))).toMatchObject({ kind: 'term' });
    expect(ids(await s.list(p, {}))).toContain(term(5001));
    await maintenance(
      `UPDATE criterika.terminos SET definicion_publicada='Corrección publicada',definicion_borrador='Secreto privado',fuente_publicada='https://example.invalid/referencia' WHERE id='${term(5001)}'`,
    );
    const r = await s.get(p, term(5001));
    expect(r).toMatchObject({
      term: {
        definicion: 'Corrección publicada',
        fuenteUrl: 'https://example.invalid/referencia',
      },
    });
    expect(JSON.stringify(r)).not.toContain('Secreto');
  });

  it('búsqueda literal sin comodines, mayúsculas, Unicode y categoría exacta', async () => {
    const p = await player();
    const s = build();
    expect(ids(await s.list(p, { q: 'BETA' }))).toHaveLength(2);
    expect(ids(await s.list(p, { q: '%' }))).toEqual([term(5002)]);
    expect(ids(await s.list(p, { q: '_' }))).toEqual([term(5002)]);
    expect(ids(await s.list(p, { q: "' OR true --" }))).toEqual([]);
    expect(ids(await s.list(p, { q: 'ámbito' }))).toEqual([term(5003)]);
    expect(ids(await s.list(p, { categoria: 'Ética' }))).toEqual([
      term(4001),
      term(4002),
      term(5001),
    ]);
    expect(ids(await s.list(p, { categoria: 'etica' }))).toEqual([]);
    expect(ids(await s.list(p, { categoria: 'ética' }))).toEqual([]);
  });

  it('pagina con nombres empatados sin duplicar ni perder y con otro tamaño', async () => {
    const p = await player();
    const s = build();
    const seen: string[] = [];
    let cursor: string | undefined;
    let limit = '2';
    for (let i = 0; i < 10; i++) {
      const r = await s.list(p, { limit, ...(cursor ? { cursor } : {}) });
      if (r.kind !== 'page') throw new Error(JSON.stringify(r));
      seen.push(...r.page.items.map((x) => x.id));
      if (!r.page.nextCursor) break;
      cursor = r.page.nextCursor;
      limit = '1'; // cambiar el tamaño no invalida el cursor
    }
    expect(seen).toEqual([
      term(4001),
      term(4002),
      term(5001),
      term(5002),
      term(5003),
    ]);
    expect(new Set(seen).size).toBe(5);
  });

  it('cursor de otra cuenta, otros filtros o ancla que ya no cumple: INVALID_CURSOR', async () => {
    const p = await player();
    const other = await player(OTHER);
    const s = build();
    const first = await s.list(p, { q: 'beta', limit: '1' });
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('c');
    const cursor = first.page.nextCursor;
    const invalid = rejected('INVALID_CURSOR');
    expect(await s.list(other, { q: 'beta', cursor })).toEqual(invalid);
    expect(await s.list(p, { q: 'alfa', cursor })).toEqual(invalid);
    expect(await s.list(p, { cursor })).toEqual(invalid);
    // El ancla (primer Beta) deja de cumplir el filtro q.
    await maintenance(
      `UPDATE criterika.terminos SET nombre_publicado='Gamma' WHERE id='${first.page.items[0].id}'`,
    );
    expect(await s.list(p, { q: 'beta', cursor })).toEqual(invalid);
    // Un ancla que el jugador no adquirió: firma válida pero fuera de sus desbloqueos.
    const foreign = cursors.encode(
      { termId: term(5004) },
      { accountId: PLAYER, filters: {} },
    );
    expect(await s.list(p, { cursor: foreign })).toEqual(invalid);
  });

  it('una publicación entre el ancla y la página no cambia la instantánea', async () => {
    const p = await player();
    const first = await build().list(p, { limit: '2' });
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('c');
    let fired = 0;
    const s = build({
      afterAnchor: async () => {
        fired++;
        // Se publica en otra conexión y se confirma antes de leer la página.
        await maintenance(
          `UPDATE criterika.terminos SET nombre_publicado='Aaa' WHERE id='${term(5001)}'`,
        );
      },
    });
    const r = await s.list(p, { limit: '2', cursor: first.page.nextCursor });
    expect(fired).toBe(1);
    // Con una instantánea por sentencia el término renombrado habría quedado antes del ancla.
    expect(ids(r)).toEqual([term(5001), term(5002)]);
    // La siguiente solicitud ya ve la publicación.
    expect(ids(await build().list(p, { limit: '1' }))).toEqual([term(5001)]);
  });

  it('sesión revocada, cuenta inhabilitada o vencida: 401 sin leer términos', async () => {
    const reads: string[] = [];
    const s = build({ reads });
    const revoked = await player();
    await h.operator.query(
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [revoked.sessionId],
    );
    const auth = rejected('AUTHENTICATION_REQUIRED');
    expect(await s.list(revoked, {})).toEqual(auth);
    expect(await s.get(revoked, term(5001))).toEqual(auth);
    const disabled = await player();
    await h.operator.query(
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [PLAYER],
    );
    expect(await s.list(disabled, {})).toEqual(auth);
    await h.operator.query(
      "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
      [PLAYER],
    );
    const expired = await player();
    const late = build({ clock: () => FUTURE, reads });
    expect(await late.list(expired, {})).toEqual(auth);
    expect(await late.get(expired, term(5001))).toEqual(auth);
    expect(reads).toEqual([]);
  });

  it('bloqueo y aceptación pendiente no impiden la consulta propia', async () => {
    const p = await player();
    await h.runner.run(
      { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
      (tx) =>
        tx.query(
          `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
           VALUES($1,$2,'BLOQUEO','Motivo privado ficticio',$3,now()-interval '1 hour',NULL)`,
          [randomUUID(), PLAYER, ADMIN],
        ),
    );
    const pending = await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.aceptaciones_legales WHERE cuenta_id=$1',
      [PLAYER],
    );
    expect(pending.rows[0].n).toBe(0);
    const s = build();
    expect(ids(await s.list(p, {}))).toHaveLength(5);
    expect((await s.get(p, term(5001))).kind).toBe('term');
  });

  it('leer no modifica desbloqueos, estados, sesiones, aceptaciones, cuentas ni auditoría', async () => {
    const p = await player();
    const s = build();
    const before = await snapshot();
    await s.list(p, { limit: '2' });
    await s.list(p, { q: 'beta' });
    await s.get(p, term(5001));
    await s.get(p, term(9999));
    expect(await snapshot()).toEqual(before);
  });
});
