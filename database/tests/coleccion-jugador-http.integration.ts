import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { CollectionCursorProtection } from '../../src/modules/collection/collection-cursor.js';
import { CollectionQueryService } from '../../src/modules/collection/collection-query.service.js';
import { PostgresCollectionReadRepository } from '../../src/modules/collection/repositories/collection-read.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const card = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const BASE_IMG = '00000000-0000-4000-8000-000000005000';
const STAGE_IMG = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-00000000500${n}`,
);
const management = new PostgresSessionManagementRepository();
const real = new PostgresCollectionReadRepository();
const cursors = new CollectionCursorProtection(Buffer.alloc(32, 8));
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
        // Solo para pruebas: observa la consulta del ancla sin tocar producción.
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
                args[0].includes('AND c.id=$2') &&
                Array.isArray(args[1]) &&
                args[1].length === 2
              )
                await options.afterAnchor?.();
              return result;
            };
          },
        });
        return work(proxy);
      }),
  };
  return new CollectionQueryService({
    runner,
    management,
    collection: {
      listOwned: (...args) => {
        options.reads?.push('list');
        return real.listOwned(...args);
      },
      getOwned: (...args) => {
        options.reads?.push('get');
        return real.getOwned(...args);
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
const maintenance = (sql: string) =>
  h.operator.query(
    `BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios de consulta de colección.'); ${sql}; COMMIT;`,
  );
const page = async (
  s: CollectionQueryService,
  p: Awaited<ReturnType<typeof player>>,
  q: Record<string, unknown> = {},
) => {
  const r = await s.list(p, q);
  if (r.kind !== 'page') throw new Error(JSON.stringify(r));
  return r.page;
};
const view = async (
  s: CollectionQueryService,
  p: Awaited<ReturnType<typeof player>>,
  id: string,
) => {
  const r = await s.get(p, id);
  if (r.kind !== 'card') throw new Error(JSON.stringify(r));
  return r.card;
};
const tables = [
  'cartas_obtenidas',
  'evoluciones_obtenidas',
  'estados_jugador',
  'movimientos_gemas',
  'sesiones',
  'aceptaciones_legales',
  'eventos_auditoria',
  'cuentas',
  'cartas',
  'etapas_carta',
];
const snapshot = async () =>
  Promise.all(
    tables.map(
      async (t) =>
        (await h.operator.query(`SELECT * FROM criterika."${t}" ORDER BY 1`))
          .rows,
    ),
  );

/**
 * Adquisiciones ficticias. Se siembran con las relaciones de origen omitidas
 * (replica) porque la consulta no las lee; los desbloqueos reales los verifican
 * las pruebas de las compras.
 */
function seed() {
  const unit = (n: number) => `00000000-0000-4000-8000-0000000002${n}0`;
  const newCard = (
    n: number,
    estado: string,
    extra = '',
    nombre = `Carta ${n}`,
  ) => `
    INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES('${unit(n - 6000)}','Unidad ${n}','Fixture',${100 + n},'PUBLICADO');
    INSERT INTO criterika.cartas(id,unidad_id,nombre_borrador,descripcion_borrador,nombre_publicado,descripcion_publicada,imagen_base_publicada_id,estado)
      VALUES('${card(n)}','${unit(n - 6000)}','Borrador secreto ${n}','Descripción secreta',${extra ? `'${nombre}','Descripción ${n}','${BASE_IMG}'` : 'NULL,NULL,NULL'},'${estado}');
    ${[1, 2, 3].map((e) => `INSERT INTO criterika.etapas_carta(carta_id,numero,imagen_publicada_id) VALUES('${card(n)}',${e},${extra ? `'${STAGE_IMG[e - 1]}'` : 'NULL'});`).join('\n')}`;
  const acquire = (who: string, n: number, stages: number[]) => `
    INSERT INTO criterika.cartas_obtenidas(jugador_id,carta_id,aprobacion_origen_id) VALUES('${who}','${card(n)}',gen_random_uuid());
    ${stages.map((e) => `INSERT INTO criterika.evoluciones_obtenidas(jugador_id,carta_obtenida_id,carta_id,numero_etapa,gemas_gastadas) SELECT '${who}',id,'${card(n)}',${e},${[150, 350, 500][e - 1]} FROM criterika.cartas_obtenidas WHERE jugador_id='${who}' AND carta_id='${card(n)}';`).join('\n')}`;
  return `SET LOCAL session_replication_role=replica;
    ${newCard(6003, 'PUBLICADO', 'x')} ${newCard(6004, 'PUBLICADO', 'x')}
    ${newCard(6005, 'DESHABILITADO', 'x')} ${newCard(6006, 'DESHABILITADO', 'x')}
    ${newCard(6007, 'BORRADOR', 'x')} ${newCard(6008, 'PUBLICADO', 'x')}
    ${acquire(PLAYER, 6003, [1])}
    ${acquire(OTHER, 6004, [1, 2])}
    ${acquire(PLAYER, 6005, [1])}
    ${acquire(OTHER, 6006, [])}
    ${acquire(PLAYER, 6008, [1, 2])}
    UPDATE criterika.etapas_carta SET habilitada=false WHERE carta_id='${card(6008)}' AND numero IN (2,3);
    ${acquire(PLAYER, 6000, [])}`.replace(
    // La carta 6000 del fixture queda sin adquirir por el jugador principal.
    /INSERT INTO criterika.cartas_obtenidas\(jugador_id,carta_id,aprobacion_origen_id\) VALUES\('[^']+','00000000-0000-4000-8000-000000006000',gen_random_uuid\(\)\);\s*/,
    '',
  );
}

beforeAll(() => h.prepare());
beforeEach(async () => {
  const { rows } = await h.operator.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
  );
  if (rows.length !== 54)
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
  await maintenance(seed());
});
afterAll(() => h.close());

describe('colección del jugador con PostgreSQL', () => {
  it('catálogo publicado no adquirido: visible, obtenida=false y sin imágenes', async () => {
    const s = build();
    const v = await view(s, await player(), card(6000));
    expect(v).toMatchObject({
      id: card(6000),
      nombre: 'Carta publicada',
      obtenida: false,
      imagenBaseMediaId: null,
      etapaActual: 0,
    });
    expect(v.evoluciones.map((e) => e.etapa)).toEqual([1, 2, 3]);
    expect(
      v.evoluciones.every(
        (e) => e.imagenMediaId === null && !e.obtenida && !e.disponible,
      ),
    ).toBe(true);
    expect(JSON.stringify(v)).not.toContain('5000');
  });

  it('misma carta para dos cuentas: sin mezclar adquisición ni imágenes', async () => {
    const s = build();
    const mine = await view(s, await player(), card(6004));
    const theirs = await view(s, await player(OTHER), card(6004));
    expect(mine).toMatchObject({
      obtenida: false,
      imagenBaseMediaId: null,
      etapaActual: 0,
    });
    expect(JSON.stringify(mine)).not.toMatch(/500[0-3]/);
    expect(theirs).toMatchObject({
      obtenida: true,
      imagenBaseMediaId: BASE_IMG,
      etapaActual: 2,
    });
    expect(theirs.evoluciones.map((e) => e.imagenMediaId)).toEqual([
      STAGE_IMG[0],
      STAGE_IMG[1],
      null,
    ]);
    expect(theirs.evoluciones.map((e) => e.disponible)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('visibilidad: deshabilitada adquirida sí; no adquirida y borrador no, con ausencias idénticas', async () => {
    const s = build();
    const p = await player();
    const o = await player(OTHER);
    expect((await view(s, p, card(6005))).obtenida).toBe(true);
    expect(await s.get(p, card(6006))).toEqual(NOT_FOUND);
    expect(await s.get(p, card(6001))).toEqual(NOT_FOUND);
    expect(await s.get(p, card(6007))).toEqual(NOT_FOUND);
    expect(await s.get(p, randomUUID())).toEqual(NOT_FOUND);
    const mine = (await page(s, p)).items.map((i) => i.id);
    expect(mine).toEqual([6000, 6003, 6004, 6005, 6008].map(card).sort());
    const theirs = (await page(s, o)).items.map((i) => i.id);
    expect(theirs).toEqual([6000, 6003, 6004, 6006, 6008].map(card).sort());
    expect((await view(s, o, card(6006))).obtenida).toBe(true);
    expect(await s.get(o, card(6005))).toEqual(NOT_FOUND);
  });

  it('tres etapas con costos existentes, progreso lineal e imágenes futuras ocultas', async () => {
    const v = await view(build(), await player(), card(6003));
    expect(v.etapaActual).toBe(1);
    expect(v.evoluciones.map((e) => [e.etapa, e.costoGemas])).toEqual([
      [1, 150],
      [2, 350],
      [3, 500],
    ]);
    expect(v.evoluciones.map((e) => e.obtenida)).toEqual([true, false, false]);
    expect(v.evoluciones.map((e) => e.disponible)).toEqual([
      false,
      true,
      false,
    ]);
    expect(v.evoluciones.map((e) => e.imagenMediaId)).toEqual([
      STAGE_IMG[0],
      null,
      null,
    ]);
  });

  it('etapa adquirida y luego deshabilitada conserva su imagen y no se ofrece como compra', async () => {
    const s = build();
    const v = await view(s, await player(), card(6008));
    expect(v.evoluciones.map((e) => e.obtenida)).toEqual([true, true, false]);
    expect(v.evoluciones.map((e) => e.imagenMediaId)).toEqual([
      STAGE_IMG[0],
      STAGE_IMG[1],
      null,
    ]);
    expect(v.evoluciones.map((e) => e.disponible)).toEqual([
      false,
      false,
      false,
    ]);
    const disabled = await view(s, await player(), card(6005));
    expect(disabled.evoluciones.every((e) => !e.disponible)).toBe(true);
    expect(disabled.evoluciones[0].imagenMediaId).toBe(STAGE_IMG[0]);
  });

  it('refleja correcciones publicadas y no filtra borradores', async () => {
    await maintenance(
      `UPDATE criterika.cartas SET nombre_publicado='Nombre corregido',nombre_borrador='Secreto nuevo',descripcion_borrador='Secreto nuevo' WHERE id='${card(6003)}'`,
    );
    const v = await view(build(), await player(), card(6003));
    expect(v.nombre).toBe('Nombre corregido');
    expect(JSON.stringify(v)).not.toMatch(/ecreto/);
  });

  it('orden por id y paginación sin duplicados ni pérdidas, con cambio de tamaño', async () => {
    const s = build();
    const p = await player();
    const all = (await page(s, p)).items.map((i) => i.id);
    expect(all).toEqual([...all].sort());
    const seen: string[] = [];
    let cursor: string | undefined;
    let limit = '2';
    for (let i = 0; i < 10; i++) {
      const r = await page(s, p, { limit, ...(cursor ? { cursor } : {}) });
      seen.push(...r.items.map((x) => x.id));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
      limit = '1';
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(all.length);
  });

  it('cursor de otra cuenta o con ancla que deja de ser visible: INVALID_CURSOR; la corrupción no', async () => {
    const s = build();
    const p = await player();
    const o = await player(OTHER);
    const first = await page(s, p, { limit: '3' });
    const cursor = first.nextCursor!;
    const invalid = rejected('INVALID_CURSOR');
    expect(await s.list(o, { cursor })).toEqual(invalid);
    // El ancla es 6004: deja de ser visible para el jugador (deshabilitada y no adquirida).
    expect(first.items.at(-1)!.id).toBe(card(6004));
    await maintenance(
      `UPDATE criterika.cartas SET estado='DESHABILITADO' WHERE id='${card(6004)}'`,
    );
    expect(await s.list(p, { cursor })).toEqual(invalid);
    // Corrupción real de publicación: error interno, nunca INVALID_CURSOR.
    await maintenance(
      `UPDATE criterika.cartas SET nombre_publicado=NULL WHERE id='${card(6008)}'`,
    );
    const ok = cursors.encode({ cardId: card(6003) }, { accountId: PLAYER });
    await expect(s.list(p, { cursor: ok })).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });

  it('un cambio confirmado entre el ancla y la página no cambia la instantánea', async () => {
    const p = await player();
    const first = await page(build(), p, { limit: '2' });
    let fired = 0;
    const s = build({
      afterAnchor: async () => {
        fired++;
        await maintenance(
          `UPDATE criterika.cartas SET nombre_publicado='Renombrada' WHERE id='${card(6008)}'`,
        );
      },
    });
    const r = await page(s, p, { limit: '10', cursor: first.nextCursor! });
    expect(fired).toBe(1);
    const renamed = r.items.find((i) => i.id === card(6008))!;
    expect(renamed.nombre).toBe('Carta 6008');
    expect((await view(build(), p, card(6008))).nombre).toBe('Renombrada');
  });

  it('sesión revocada, cuenta en cancelación o vencida: 401 sin leer la colección', async () => {
    const reads: string[] = [];
    const s = build({ reads });
    const auth = rejected('AUTHENTICATION_REQUIRED');
    const revoked = await player();
    await h.operator.query(
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [revoked.sessionId],
    );
    expect(await s.list(revoked, {})).toEqual(auth);
    expect(await s.get(revoked, card(6000))).toEqual(auth);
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
    expect(await late.get(expired, card(6000))).toEqual(auth);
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
    const accepted = await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.aceptaciones_legales WHERE cuenta_id=$1',
      [PLAYER],
    );
    expect(accepted.rows[0].n).toBe(0);
    const s = build();
    expect((await page(s, p)).items).toHaveLength(5);
    expect((await view(s, p, card(6003))).obtenida).toBe(true);
  });

  it('leer no modifica adquisiciones, economía, sesiones, aceptaciones ni auditoría', async () => {
    const s = build();
    const p = await player();
    const before = await snapshot();
    await page(s, p, { limit: '2' });
    await view(s, p, card(6003));
    await s.get(p, randomUUID());
    expect(await snapshot()).toEqual(before);
  });
});
