import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import { LearningPathCursorProtection } from '../../src/modules/content/learning-path-cursor.js';
import { LearningPathQueryService } from '../../src/modules/content/learning-path-query.service.js';
import { PlayerLearningPathReader } from '../../src/modules/content/player-learning-path.module.js';
import { GameContentRepository } from '../../src/modules/content/repositories/game-content.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const n = (v: number) =>
  '00000000-0000-4000-8000-' + v.toString(16).padStart(12, '0');
const U = {
  a: n(0x100),
  b: n(0x110),
  c: n(0x120),
  d: n(0x130),
  e: n(0x140),
  f: n(0x150),
};
const REV = {
  [0x101]: n(0x200),
  [0x102]: n(0x201),
  [0x103]: n(0x202),
} as Record<number, string>;
const management = new PostgresSessionManagementRepository();
const reader = new PlayerLearningPathReader(new GameContentRepository());
const cursors = new LearningPathCursorProtection(Buffer.alloc(32, 8));
const rejected = (code: string) => ({ kind: 'rejected', code });
const FUTURE = new Date(Date.now() + 3650 * 86400000);

function build(
  options: {
    clock?: () => Date;
    beforePath?: () => Promise<void>;
    reads?: string[];
  } = {},
) {
  const runner = {
    read: <T>(work: (tx: PoolClient) => Promise<T>) =>
      h.runner.read((tx) => {
        // Solo para pruebas: ejecuta un cambio confirmado antes de la consulta del camino.
        const proxy = new Proxy(tx, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== 'query' || typeof value !== 'function')
              return typeof value === 'function' ? value.bind(target) : value;
            return async (...args: unknown[]) => {
              if (
                typeof args[0] === 'string' &&
                args[0].includes('FROM criterika.unidades u')
              )
                await options.beforePath?.();
              return (value as (...a: unknown[]) => Promise<unknown>).apply(
                target,
                args,
              );
            };
          },
        });
        return work(proxy);
      }),
  };
  return new LearningPathQueryService({
    runner,
    management,
    path: {
      findForPlayer: (...args) => {
        options.reads?.push('path');
        return reader.findForPlayer(...args);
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
    `BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios del camino de aprendizaje.'); SET LOCAL session_replication_role=replica; ${sql}; COMMIT;`,
  );
const approve = (who: string, level: number) => {
  const attempt = randomUUID();
  return `INSERT INTO criterika.intentos_nivel(id,jugador_id,nivel_id,revision_id,estado,motivo_finalizacion,iniciado_en,ultima_comunicacion_en,finalizado_en,zona_horaria,gemas_previstas,xp_prevista)
      VALUES('${attempt}','${who}','${n(level)}','${REV[level]}','APROBADO','TODAS_SUPERADAS',now()-interval '2 days',now()-interval '2 days',now()-interval '2 days','America/Mexico_City',150,100);
    INSERT INTO criterika.aprobaciones_nivel(id,jugador_id,nivel_id,intento_origen_id,aprobada_en,gemas_otorgadas,xp_otorgada)
      VALUES(gen_random_uuid(),'${who}','${n(level)}','${attempt}',now()-interval '2 days',150,100);`;
};
const newLevel = (id: number, unit: string, orden: number, estado: string) => `
  INSERT INTO criterika.niveles(id,unidad_id,orden,tipo,nombre_borrador,estado,revision_publicada_id)
    VALUES('${n(id)}','${unit}',${orden},'NORMAL','Borrador ${id}','${estado}',${estado === 'BORRADOR' ? 'NULL' : `'${n(id + 0x1000)}'`});
  ${estado === 'BORRADOR' ? '' : `INSERT INTO criterika.revisiones_nivel(id,nivel_id,numero,nombre_publicado) VALUES('${n(id + 0x1000)}','${n(id)}',1,'Nivel publicado ${id.toString(16)}');`}`;
const newUnit = (id: string, orden: number, nombre: string) =>
  `INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES('${id}','${nombre}','Descripción ficticia',${orden},'PUBLICADO');`;

const page = async (
  s: LearningPathQueryService,
  p: Awaited<ReturnType<typeof player>>,
  q: Record<string, unknown> = {},
) => {
  const r = await s.list(p, q);
  if (r.kind !== 'page') throw new Error(JSON.stringify(r));
  return r.page;
};
const flat = (
  items: {
    id: string;
    niveles: {
      id: string;
      motivoNoDisponible: string | null;
      completado: boolean;
    }[];
  }[],
) =>
  Object.fromEntries(
    items.flatMap((u) => u.niveles.map((l) => [l.id, l.motivoNoDisponible])),
  );
const tables = [
  'intentos_nivel',
  'actividades_intento',
  'aprobaciones_nivel',
  'compras_vidas',
  'estados_jugador',
  'movimientos_gemas',
  'sesiones',
  'aceptaciones_legales',
  'eventos_auditoria',
  'cuentas',
  'sanciones',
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
  // Unidad e: publicada pero con solo un nivel en borrador. Unidad f: dos niveles publicados y uno en borrador.
  await maintenance(`
    ${newUnit(U.e, 5, 'Unidad sin niveles visibles')}
    ${newLevel(0x141, U.e, 1, 'BORRADOR')}
    ${newUnit(U.f, 6, 'Unidad final')}
    ${newLevel(0x151, U.f, 1, 'PUBLICADO')}
    ${newLevel(0x152, U.f, 2, 'PUBLICADO')}
    ${newLevel(0x153, U.f, 3, 'BORRADOR')}
    ${approve(OTHER, 0x101)} ${approve(OTHER, 0x102)} ${approve(OTHER, 0x103)}`);
});
afterAll(() => h.close());

describe('camino de aprendizaje del jugador con PostgreSQL', () => {
  it('dos jugadores con aprobaciones distintas ven su propio progreso', async () => {
    const s = build();
    const mine = (await page(s, await player())).items;
    expect(mine.map((u) => u.id)).toEqual([U.a, U.b, U.c, U.f]);
    expect(mine[0]).toMatchObject({ completada: false, nivelesCompletados: 1 });
    expect(flat(mine)).toEqual({
      [n(0x101)]: null,
      [n(0x102)]: null,
      [n(0x103)]: 'PRERREQUISITO',
      [n(0x111)]: 'PRERREQUISITO',
      [n(0x121)]: 'UNIDAD_DESHABILITADA',
      [n(0x151)]: 'PRERREQUISITO',
      [n(0x152)]: 'PRERREQUISITO',
    });
    expect(mine[0].niveles.map((l) => l.completado)).toEqual([
      true,
      false,
      false,
    ]);
    const theirs = (await page(s, await player(OTHER))).items;
    expect(theirs[0]).toMatchObject({
      completada: true,
      nivelesCompletados: 3,
    });
    expect(flat(theirs)).toEqual({
      [n(0x101)]: null,
      [n(0x102)]: null,
      [n(0x103)]: null,
      [n(0x111)]: 'CARTA_NO_DISPONIBLE',
      [n(0x121)]: 'UNIDAD_DESHABILITADA',
      [n(0x151)]: 'PRERREQUISITO',
      [n(0x152)]: 'PRERREQUISITO',
    });
    expect(theirs[0].niveles.every((l) => l.completado)).toBe(true);
  });

  it('el prerrequisito de la página anterior se respeta; completarlo lo levanta con el mismo tamaño', async () => {
    const s = build();
    const p = await player();
    const first = await page(s, p, { limit: '1' });
    expect(first.items.map((u) => u.id)).toEqual([U.a]);
    const second = await page(s, p, { limit: '1', cursor: first.nextCursor! });
    expect(second.items.map((u) => u.id)).toEqual([U.b]);
    expect(second.items[0].niveles[0]).toMatchObject({
      id: n(0x111),
      disponible: false,
      motivoNoDisponible: 'PRERREQUISITO',
    });
    await maintenance(`${approve(PLAYER, 0x102)} ${approve(PLAYER, 0x103)}`);
    const again = await page(s, p, { limit: '1', cursor: first.nextCursor! });
    expect(again.items.map((u) => u.id)).toEqual([U.b]);
    expect(again.items[0].niveles[0].motivoNoDisponible).toBe(
      'CARTA_NO_DISPONIBLE',
    );
  });

  it('paginar por unidades concatena exactamente el recorrido completo, con tamaños distintos', async () => {
    const s = build();
    const p = await player();
    const all = (await page(s, p)).items;
    const seen = [];
    let cursor: string | undefined;
    let limit = '3';
    for (let i = 0; i < 6; i++) {
      const r = await page(s, p, { limit, ...(cursor ? { cursor } : {}) });
      seen.push(...r.items);
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
      limit = '1';
    }
    expect(seen).toEqual(all);
  });

  it('contenido deshabilitado no se salta y el progreso completado se conserva', async () => {
    await maintenance(
      `UPDATE criterika.niveles SET estado='DESHABILITADO' WHERE id IN ('${n(0x101)}','${n(0x102)}')`,
    );
    const items = (await page(build(), await player())).items;
    expect(items[0]).toMatchObject({ nivelesCompletados: 1 });
    expect(
      items[0].niveles.map((l) => [l.completado, l.motivoNoDisponible]),
    ).toEqual([
      [true, 'DESHABILITADO'],
      [false, 'DESHABILITADO'],
      [false, 'PRERREQUISITO'],
    ]);
    // La unidad deshabilitada se conserva en el camino y no se ofrece.
    expect(items[2].niveles[0].motivoNoDisponible).toBe('UNIDAD_DESHABILITADA');
  });

  it('borradores y unidades sin niveles visibles no aparecen; el nivel en borrador de una unidad visible tampoco', async () => {
    const items = (await page(build(), await player())).items;
    const ids = items.map((u) => u.id);
    expect(ids).not.toContain(U.d);
    expect(ids).not.toContain(U.e);
    expect(items.find((u) => u.id === U.f)!.niveles.map((l) => l.id)).toEqual([
      n(0x151),
      n(0x152),
    ]);
    expect(JSON.stringify(items)).not.toMatch(/Borrador|borrador/);
  });

  it('cursor de otra cuenta o ancla que deja de ser visible: INVALID_CURSOR; corrupción real, no', async () => {
    const s = build();
    const p = await player();
    const o = await player(OTHER);
    const first = await page(s, p, { limit: '2' });
    const cursor = first.nextCursor!;
    const invalid = rejected('INVALID_CURSOR');
    expect(await s.list(o, { cursor })).toEqual(invalid);
    expect(first.items.at(-1)!.id).toBe(U.b);
    await maintenance(
      `UPDATE criterika.unidades SET estado='BORRADOR' WHERE id='${U.b}'`,
    );
    expect(await s.list(p, { cursor })).toEqual(invalid);
    await maintenance(
      `UPDATE criterika.unidades SET estado='PUBLICADO' WHERE id='${U.b}'`,
    );
    expect((await page(s, p, { cursor })).items.map((u) => u.id)).toEqual([
      U.c,
      U.f,
    ]);
    // Un nivel publicado sin nombre publicado es una inconsistencia interna, no un cursor inválido.
    await maintenance(
      `UPDATE criterika.niveles SET revision_publicada_id=gen_random_uuid() WHERE id='${n(0x152)}'`,
    );
    await expect(s.list(p, { cursor })).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
    await expect(s.list(p, {})).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });

  it('un cambio de orden entre solicitudes usa el orden vigente de la nueva instantánea', async () => {
    const s = build();
    const p = await player();
    const first = await page(s, p, { limit: '1' });
    expect(first.items.map((u) => u.id)).toEqual([U.a]);
    await maintenance(
      `UPDATE criterika.unidades SET orden=7 WHERE id='${U.a}'`,
    );
    const next = await page(s, p, { cursor: first.nextCursor! });
    expect(next).toEqual({ items: [], nextCursor: null });
    expect((await page(s, p)).items.map((u) => u.id)).toEqual([
      U.b,
      U.c,
      U.f,
      U.a,
    ]);
  });

  it('un cambio confirmado antes de la consulta de contenido no altera la instantánea de la solicitud', async () => {
    const p = await player();
    let fired = 0;
    const s = build({
      beforePath: async () => {
        fired++;
        await maintenance(`${approve(PLAYER, 0x102)}
          UPDATE criterika.unidades SET estado='BORRADOR' WHERE id='${U.f}'`);
      },
    });
    const during = (await page(s, p)).items;
    expect(fired).toBe(1);
    expect(during.map((u) => u.id)).toEqual([U.a, U.b, U.c, U.f]);
    expect(during[0].niveles[1].completado).toBe(false);
    const after = (await page(build(), p)).items;
    expect(after.map((u) => u.id)).toEqual([U.a, U.b, U.c]);
    expect(after[0].niveles[1].completado).toBe(true);
  });

  it('sesión revocada, cuenta en cancelación o vencida: 401 sin leer el camino', async () => {
    const reads: string[] = [];
    const s = build({ reads });
    const auth = rejected('AUTHENTICATION_REQUIRED');
    const revoked = await player();
    await h.operator.query(
      'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
      [revoked.sessionId],
    );
    expect(await s.list(revoked, {})).toEqual(auth);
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
    expect(
      await build({ clock: () => FUTURE, reads }).list(expired, {}),
    ).toEqual(auth);
    expect(reads).toEqual([]);
  });

  it('una sanción activa no impide consultar el camino propio', async () => {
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
    expect((await page(build(), p)).items).toHaveLength(4);
  });

  it('textos válidos de 120 y 2000 puntos de código suplementarios se leen completos', async () => {
    const emoji = (count: number) => '😀'.repeat(count);
    await maintenance(`
      UPDATE criterika.unidades SET nombre='${emoji(120)}',descripcion='${emoji(2000)}' WHERE id='${U.a}';
      UPDATE criterika.revisiones_nivel SET nombre_publicado='${emoji(120)}' WHERE id='${n(0x200)}'`);
    const [unit] = (await page(build(), await player())).items;
    expect(unit.nombre).toBe(emoji(120));
    expect(unit.descripcion).toBe(emoji(2000));
    expect(unit.niveles[0].nombre).toBe(emoji(120));
  });

  it('consultar no crea intentos ni reservas ni modifica vidas, economía, sesiones ni auditoría', async () => {
    const s = build();
    const p = await player();
    const before = await snapshot();
    await page(s, p, { limit: '1' });
    await page(s, p);
    expect(await snapshot()).toEqual(before);
    const active = await h.operator.query(
      "SELECT count(*)::int AS n FROM criterika.intentos_nivel WHERE jugador_id=$1 AND estado='ACTIVO'",
      [PLAYER],
    );
    expect(active.rows[0].n).toBe(0);
  });
});
