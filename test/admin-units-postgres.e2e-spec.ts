import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_UNITS_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const PLAYER_2 = '00000000-0000-4000-8000-0000000000c2';
const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

function localOperatorUrl(): string {
  const value = process.env['PERSISTENCE_TEST_ADMIN_URL'] ?? '';
  const u = new URL(value);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    u.pathname !== `/${process.env['DB_NAME']}`
  )
    throw new Error('La prueba HTTP requiere una base local desechable.');
  return value;
}

const KEY = () => randomUUID();
const LOCK_KEY = "hashtext('criterika:catalogo-unidades')";

describe.skipIf(!integrationEnabled)(
  'unidades administrativas con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let playerToken: string;
    const base = '/api/v1/admin/units';
    const bearer = (r: request.Test, token = adminToken) =>
      r.set('Authorization', `Bearer ${token}`);
    const read = (path = '', token = adminToken) =>
      bearer(request(app.getHttpServer()).get(base + path), token);
    const send = (
      method: 'post' | 'patch' | 'delete',
      path: string,
      o: { key?: string; match?: string; body?: object; token?: string } = {},
    ) => {
      let r = bearer(
        request(app.getHttpServer())[method](base + path),
        o.token,
      ).set('Idempotency-Key', o.key ?? KEY());
      if (o.match) r = r.set('If-Match', o.match);
      return o.body ? r.send(o.body) : r;
    };
    const reason = { motivo: 'Motivo suficiente de la prueba.' };
    const count = async (sql: string, params: unknown[] = []) =>
      (await operator.query(sql, params)).rows[0].n as number;
    const audits = () =>
      count('SELECT count(*)::int AS n FROM criterika.eventos_auditoria');
    const keys = () =>
      count('SELECT count(*)::int AS n FROM criterika.controles_idempotencia');
    const unitsCount = () =>
      count('SELECT count(*)::int AS n FROM criterika.unidades');
    const create = async (nombre = 'Unidad') =>
      (
        await send('post', '', {
          body: { nombre, descripcion: 'Descripción de la unidad.' },
        }).expect(201)
      ).body as { id: string; orden: number; version: number };
    const catalogVersion = async () =>
      Number((await read('?limit=1').expect(200)).body.versionCatalogo);
    const order = async () =>
      (
        await operator.query(
          'SELECT id FROM criterika.unidades ORDER BY orden,id',
        )
      ).rows.map((r) => r.id as string);
    /** Fictitious content written under the maintenance context, never through the API. */
    const seed = async (sql: string) => {
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios.')",
        );
        await client.query('SET LOCAL session_replication_role=replica');
        await client.query(sql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    const reset = () =>
      seed(`DELETE FROM criterika.generaciones_tablero; DELETE FROM criterika.actividades;
            DELETE FROM criterika.nivel_terminos_borrador; DELETE FROM criterika.revisiones_nivel;
            DELETE FROM criterika.niveles; DELETE FROM criterika.etapas_carta; DELETE FROM criterika.cartas;
            DELETE FROM criterika.unidades; DELETE FROM criterika.archivos;`);
    const seedUnit = (
      n: number,
      o: { estado?: string; orden: number; fijada?: boolean },
    ) =>
      seed(`INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado,estructura_fijada)
            VALUES ('${id(n)}','U${n}','F',${o.orden},'${o.estado ?? 'BORRADOR'}',${o.fijada ?? false})`);
    /** A level with a published revision when it is PUBLICADO or DESHABILITADO. */
    const seedLevel = (
      n: number,
      unit: number,
      o: { orden: number; tipo?: string; estado?: string },
    ) => {
      const estado = o.estado ?? 'BORRADOR';
      const published = estado !== 'BORRADOR';
      return seed(
        `INSERT INTO criterika.niveles(id,unidad_id,orden,tipo,nombre_borrador,estado,revision_publicada_id)
         VALUES ('${id(n)}','${id(unit)}',${o.orden},'${o.tipo ?? 'NORMAL'}','N','${estado}',${published ? `'${id(n + 0x1000)}'` : 'NULL'});
         ${published ? `INSERT INTO criterika.revisiones_nivel(id,nivel_id,numero,nombre_publicado) VALUES ('${id(n + 0x1000)}','${id(n)}',1,'P');` : ''}`,
      );
    };
    const seedCard = (
      n: number,
      unit: number,
      estado = 'PUBLICADO',
      media?: number,
    ) =>
      seed(
        `${media === undefined ? '' : `INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,sha256,estado) VALUES ('${id(media)}','prueba/${media}','CARTA_BASE','image/png',10,decode(repeat('ab',32),'hex'),'ACTIVO');`}
         INSERT INTO criterika.cartas(id,unidad_id,nombre_borrador,descripcion_borrador,imagen_base_borrador_id,estado)
         VALUES ('${id(n)}','${id(unit)}','C','C',${media === undefined ? 'NULL' : `'${id(media)}'`},'${estado}')`,
      );
    /** A unit that satisfies every publication rule. */
    const seedComplete = async (
      unit: number,
      orden: number,
      estado = 'BORRADOR',
    ) => {
      await seedUnit(unit, { orden, estado });
      await seedLevel(unit + 1, unit, { orden: 1, estado: 'PUBLICADO' });
      await seedLevel(unit + 2, unit, {
        orden: 2,
        tipo: 'FINAL_UNIDAD',
        estado: 'PUBLICADO',
      });
      await seedCard(unit + 3, unit, 'PUBLICADO');
    };
    const issueAdmin = () =>
      app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
    const blockedCount = async () =>
      Number(
        (
          await operator.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_stat_activity
             WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`,
          )
        ).rows[0].n,
      );
    /** Waits for real lock waits observed in the server, not for a fixed pause. */
    const waitUntilBlocked = async (atLeast = 1) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if ((await blockedCount()) >= atLeast) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('La operación nunca quedó esperando un bloqueo.');
    };
    const holder = async (sql: string, params: unknown[]) => {
      const client = await operator.connect();
      await client.query('BEGIN');
      await client.query(sql, params);
      return {
        client,
        release: async (commit = true) => {
          try {
            await client.query(commit ? 'COMMIT' : 'ROLLBACK');
          } finally {
            client.release();
          }
        },
      };
    };

    beforeAll(async () => {
      if (
        process.env['NODE_ENV'] !== 'test' ||
        !['127.0.0.1', 'localhost', '::1'].includes(
          process.env['DB_HOST'] ?? '',
        ) ||
        !/^criterika_prueba_[a-z0-9_]+$/.test(process.env['DB_NAME'] ?? '')
      )
        throw new Error('La prueba HTTP requiere una base local desechable.');
      vi.stubEnv('PRIVACY_RESPONSIBLE_NAME', 'Responsable ficticio');
      vi.stubEnv('PRIVACY_CONTACT_EMAIL', 'ficticio@example.invalid');
      vi.stubEnv('PRIVACY_POSTAL_ADDRESS', 'Domicilio ficticio');
      operator = new Pool({ connectionString: localOperatorUrl(), max: 6 });
      const { rows: tables } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (tables.length !== 54)
        throw new Error('Preparar la base desechable con migración 0001.');
      await operator.query(
        'TRUNCATE ' +
          tables
            .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
            .join(',') +
          ' CASCADE',
      );
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ),
      );
      await operator.query(
        `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento,correo_confirmado_en)
         VALUES ($1,'JUGADOR','jugador1@example.invalid','jugador1@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      // The address limit has its own tests; this suite creates dozens of terms.
      const module = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(REGISTRATION_RATE_LIMITER)
        .useValue({ check: async () => ({ allowed: true as const }) })
        .compile();
      app = module.createNestApplication();
      await app.init();
      adminToken = (await issueAdmin()).accessToken;
      playerToken = (
        await app
          .get(TransactionRunner)
          .run(
            { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
            (tx) =>
              app
                .get(RegistrationPlayerSessionsService)
                .issueForNewPlayer(tx, PLAYER, new Date()),
          )
      ).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    beforeEach(reset);

    it('crear: al final como borrador, ETag fuerte, auditoría del administrador y repetición idempotente', async () => {
      await create('Primera');
      const auditBefore = await audits();
      const key = KEY();
      const body = { nombre: 'Segunda', descripcion: 'Texto.' };
      const r = await send('post', '', { key, body }).expect(201);
      expect(r.headers['etag']).toBe('"v1"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.body).toMatchObject({
        nombre: 'Segunda',
        orden: 2,
        estado: 'BORRADOR',
        estructuraFijada: false,
        cartaId: null,
        nivelesIds: [],
        version: 1,
      });
      expect(r.body.advertencias).toContain('La unidad no tiene niveles.');
      const events = (
        await operator.query(
          'SELECT actor_tipo,administrador_id FROM criterika.eventos_auditoria WHERE recurso_id=$1',
          [r.body.id],
        )
      ).rows;
      expect(events).toEqual([
        { actor_tipo: 'ADMINISTRADOR', administrador_id: ADMIN },
      ]);
      expect(await audits()).toBe(auditBefore + 1);
      const replay = await send('post', '', { key, body }).expect(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      expect(await unitsCount()).toBe(2);
      const other = await send('post', '', {
        key,
        body: { ...body, nombre: 'Otra' },
      });
      expect(other.status).toBe(409);
      expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await unitsCount()).toBe(2);
    });

    it('la lista sale por posición con la versión del catálogo como ETag, que cambia al crear y reordenar pero no al renombrar', async () => {
      const a = await create('A');
      const b = await create('B');
      const list = await read().expect(200);
      expect(list.body.items.map((u: { id: string }) => u.id)).toEqual([
        a.id,
        b.id,
      ]);
      expect(list.headers['etag']).toBe(`"v${list.body.versionCatalogo}"`);
      expect(Number.isSafeInteger(list.body.versionCatalogo)).toBe(true);
      expect(list.body.versionCatalogo).toBeGreaterThanOrEqual(1);
      const v0 = list.body.versionCatalogo as number;
      expect(await catalogVersion()).toBe(v0);
      await send('patch', `/${a.id}`, {
        match: '"v1"',
        body: { nombre: 'A renombrada' },
      }).expect(200);
      expect(await catalogVersion()).toBe(v0);
      await create('C');
      const v1 = await catalogVersion();
      expect(v1).not.toBe(v0);
      const ids = await order();
      await send('post', '/order', {
        match: `"v${v1}"`,
        body: { idsOrdenados: [ids[2], ids[1], ids[0]] },
      }).expect(200);
      expect(await catalogVersion()).not.toBe(v1);
    });

    it('paginación con cursor firmado: estable, y cursores alterados, de otro uso o con ancla eliminada se rechazan', async () => {
      const made = [await create('P1'), await create('P2'), await create('P3')];
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 6; i++) {
        const page: {
          body: {
            items: { id: string }[];
            nextCursor: string | null;
            versionCatalogo: number;
          };
        } = await read(
          `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        ).expect(200);
        seen.push(...page.body.items.map((u) => u.id));
        cursor = page.body.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toEqual(made.map((u) => u.id));
      const first = (await read('?limit=1').expect(200)).body
        .nextCursor as string;
      for (const bad of [
        `?cursor=${encodeURIComponent(first.slice(0, -2) + 'AA')}`,
        '?cursor=basura',
      ]) {
        const r = await read(bad);
        expect(r.status, bad).toBe(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
      }
      await send('delete', `/${made[0].id}`, { match: '"v1"' }).expect(204);
      const stale = await read(`?limit=1&cursor=${encodeURIComponent(first)}`);
      expect(stale.status).toBe(400);
      expect(stale.body.code).toBe('INVALID_CURSOR');
    });

    it('detalle: niveles en orden, carta y advertencias de lo que falta; 404 y 400', async () => {
      await seedUnit(0x100, { orden: 1 });
      await seedLevel(0x101, 0x100, { orden: 2, tipo: 'FINAL_UNIDAD' });
      await seedLevel(0x102, 0x100, { orden: 1 });
      await seedCard(0x103, 0x100, 'BORRADOR');
      const r = await read(`/${id(0x100)}`).expect(200);
      expect(r.headers['etag']).toBe('"v1"');
      expect(r.body).toMatchObject({
        nivelesIds: [id(0x102), id(0x101)],
        cartaId: id(0x103),
        estado: 'BORRADOR',
      });
      expect(r.body.advertencias).toEqual(
        expect.arrayContaining([
          'Todos los niveles de la unidad deben estar publicados.',
          'La carta de la unidad debe estar publicada.',
        ]),
      );
      expect((await read(`/${randomUUID()}`)).status).toBe(404);
      expect((await read('/basura')).status).toBe(400);
    });

    it('corregir: precondiciones de If-Match y versión que sube una sola vez', async () => {
      const u = await create();
      const auditBefore = await audits();
      expect(
        (await send('patch', `/${u.id}`, { body: { nombre: 'X' } })).status,
      ).toBe(428);
      expect(
        (
          await send('patch', `/${u.id}`, {
            match: '"v9"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(412);
      expect(
        (
          await send('patch', `/${u.id}`, {
            match: '"v999999999999999999999999"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(412);
      expect(
        (
          await send('patch', `/${u.id}`, {
            match: 'W/"v1"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(400);
      expect(await audits()).toBe(auditBefore);
      const ok = await send('patch', `/${u.id}`, {
        match: '"v1"',
        body: { descripcion: 'Nueva.' },
      }).expect(200);
      expect(ok.body).toMatchObject({ version: 2, descripcion: 'Nueva.' });
      expect(
        (
          await send('patch', `/${randomUUID()}`, {
            match: '"v1"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(404);
    });

    it('reordenar: mueve solo lo que cambia, conserva los huecos, responde con el catálogo nuevo y se repite sin efecto', async () => {
      await seedUnit(0x100, { orden: 1 });
      await seedUnit(0x110, { orden: 3 });
      await seedUnit(0x120, { orden: 7 });
      const v = await catalogVersion();
      const key = KEY();
      const body = { idsOrdenados: [id(0x100), id(0x120), id(0x110)] };
      const r = await send('post', '/order', {
        key,
        match: `"v${v}"`,
        body,
      }).expect(200);
      expect(
        r.body.items.map((u: { id: string; orden: number }) => [u.id, u.orden]),
      ).toEqual([
        [id(0x100), 1],
        [id(0x120), 3],
        [id(0x110), 7],
      ]);
      expect(r.body.nextCursor).toBeNull();
      expect(r.headers['etag']).toBe(`"v${r.body.versionCatalogo}"`);
      expect(r.body.versionCatalogo).not.toBe(v);
      const versions = (
        await operator.query(
          'SELECT id,version::int AS v FROM criterika.unidades ORDER BY id',
        )
      ).rows;
      expect(versions).toEqual([
        { id: id(0x100), v: 1 },
        { id: id(0x110), v: 2 },
        { id: id(0x120), v: 2 },
      ]);
      const replay = await send('post', '/order', {
        key,
        match: `"v${v}"`,
        body,
      }).expect(200);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      expect(await order()).toEqual([id(0x100), id(0x120), id(0x110)]);
    });

    it('reordenar: versión de catálogo vieja 412, conjunto incompleto o ajeno 422 con errores, tramo usado 409, sin efectos', async () => {
      await seedUnit(0x100, { orden: 1, estado: 'PUBLICADO', fijada: true });
      await seedUnit(0x110, { orden: 2 });
      await seedUnit(0x120, { orden: 3 });
      const v = await catalogVersion();
      const auditBefore = await audits();
      const keysBefore = await keys();
      const ids = [id(0x100), id(0x110), id(0x120)];
      expect(
        (
          await send('post', '/order', {
            match: `"v${v + 1}"`,
            body: { idsOrdenados: ids },
          })
        ).status,
      ).toBe(412);
      expect(
        (await send('post', '/order', { body: { idsOrdenados: ids } })).status,
      ).toBe(428);
      const partial = await send('post', '/order', {
        match: `"v${v}"`,
        body: { idsOrdenados: [ids[0], ids[1]] },
      });
      expect(partial.status).toBe(422);
      expect(partial.body.code).toBe('VALIDATION_FAILED');
      expect(partial.body.errors).toEqual([
        {
          path: 'idsOrdenados',
          code: 'MISSING_IDS',
          message: 'La lista omite unidades del catálogo.',
        },
      ]);
      const foreign = await send('post', '/order', {
        match: `"v${v}"`,
        body: { idsOrdenados: [...ids, randomUUID()] },
      });
      expect(foreign.body.errors.map((e: { code: string }) => e.code)).toEqual([
        'UNKNOWN_IDS',
      ]);
      const locked = await send('post', '/order', {
        match: `"v${v}"`,
        body: { idsOrdenados: [ids[1], ids[0], ids[2]] },
      });
      expect(locked.status).toBe(409);
      expect(locked.body.code).toBe('STRUCTURE_LOCKED');
      expect(await order()).toEqual(ids);
      expect(await audits()).toBe(auditBefore);
      expect(await keys()).toBe(keysBefore);
      // El tramo libre sí se puede reordenar.
      await send('post', '/order', {
        match: `"v${v}"`,
        body: { idsOrdenados: [ids[0], ids[2], ids[1]] },
      }).expect(200);
      expect(await order()).toEqual([ids[0], ids[2], ids[1]]);
    });

    it('dos reordenaciones concurrentes con el mismo catálogo: una 200 y la otra 412', async () => {
      await seedUnit(0x100, { orden: 1 });
      await seedUnit(0x110, { orden: 2 });
      const v = await catalogVersion();
      const lock = await holder(
        `SELECT pg_advisory_xact_lock(${LOCK_KEY})`,
        [],
      );
      let results: request.Response[] = [];
      try {
        const a = send('post', '/order', {
          match: `"v${v}"`,
          body: { idsOrdenados: [id(0x110), id(0x100)] },
        }).then((r) => r);
        const b = send('post', '/order', {
          match: `"v${v}"`,
          body: { idsOrdenados: [id(0x100), id(0x110)] },
        }).then((r) => r);
        await waitUntilBlocked(2);
        await lock.release();
        results = await Promise.all([a, b]);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([
        200, 412,
      ]);
    });

    it('creaciones concurrentes: cada una recibe una posición distinta y consecutiva', async () => {
      const lock = await holder(
        `SELECT pg_advisory_xact_lock(${LOCK_KEY})`,
        [],
      );
      let results: request.Response[] = [];
      try {
        const calls = [1, 2, 3].map((n) =>
          send('post', '', {
            body: { nombre: `Concurrente ${n}`, descripcion: 'Texto.' },
          }).then((r) => r),
        );
        await waitUntilBlocked(3);
        await lock.release();
        results = await Promise.all(calls);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(
        results.map((r) => r.body.orden as number).sort((x, y) => x - y),
      ).toEqual([1, 2, 3]);
    });

    it('el catálogo admite 100 unidades como máximo: la 101 es 409 y no deja rastro', async () => {
      await seed(
        `INSERT INTO criterika.unidades(id,nombre,descripcion,orden) SELECT gen_random_uuid(),'U'||g,'F',g FROM generate_series(1,100) g`,
      );
      const keysBefore = await keys();
      const r = await send('post', '', {
        body: { nombre: 'Sobra', descripcion: 'Texto.' },
      });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('STATE_CONFLICT');
      expect(await unitsCount()).toBe(100);
      expect(await keys()).toBe(keysBefore);
      expect((await read('?limit=100').expect(200)).body.items).toHaveLength(
        100,
      );
    });

    it('publicar: una unidad incompleta es 422 con el motivo de cada requisito y no cambia nada', async () => {
      await seedUnit(0x100, { orden: 1 });
      const auditBefore = await audits();
      const r = await send('post', `/${id(0x100)}/publish`, {
        match: '"v1"',
        body: reason,
      });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('VALIDATION_FAILED');
      expect(r.body.errors.map((e: { code: string }) => e.code)).toEqual([
        'NO_LEVELS',
        'FINAL_LEVEL_COUNT',
        'MISSING_CARD',
      ]);
      expect((await read(`/${id(0x100)}`)).body).toMatchObject({
        estado: 'BORRADOR',
        version: 1,
      });
      expect(await audits()).toBe(auditBefore);
    });

    it('ciclo publicar, deshabilitar y habilitar: motivo en la auditoría, estados válidos, advertencia de progresión y revalidación al habilitar', async () => {
      await seedComplete(0x200, 1);
      await seedComplete(0x300, 2, 'PUBLICADO');
      const pub = await send('post', `/${id(0x200)}/publish`, {
        match: '"v1"',
        body: { motivo: '  Publicación inicial completa.  ' },
      }).expect(200);
      expect(pub.body).toMatchObject({
        estado: 'PUBLICADO',
        version: 2,
        advertencias: [],
      });
      expect(
        (
          await send('post', `/${id(0x200)}/publish`, {
            match: '"v2"',
            body: reason,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await send('post', `/${id(0x200)}/enable`, {
            match: '"v2"',
            body: reason,
          })
        ).status,
      ).toBe(409);
      const dis = await send('post', `/${id(0x200)}/disable`, {
        match: '"v2"',
        body: { motivo: 'Se retira para revisión.' },
      }).expect(200);
      expect(dis.body).toMatchObject({ estado: 'DESHABILITADO', version: 3 });
      expect(dis.body.advertencias).toEqual([
        'La progresión hacia las unidades siguientes queda bloqueada mientras esta unidad esté deshabilitada.',
      ]);
      expect(
        (
          await send('post', `/${id(0x200)}/disable`, {
            match: '"v3"',
            body: reason,
          })
        ).status,
      ).toBe(409);
      // Un nivel que dejó de estar publicado impide volver a habilitar.
      await seed(
        `UPDATE criterika.niveles SET estado='DESHABILITADO' WHERE id='${id(0x201)}'`,
      );
      const blocked = await send('post', `/${id(0x200)}/enable`, {
        match: '"v3"',
        body: reason,
      });
      expect(blocked.status).toBe(422);
      expect(blocked.body.errors).toEqual([
        {
          path: `nivelesIds/${id(0x201)}`,
          code: 'LEVEL_NOT_PUBLISHED',
          message: 'Todos los niveles de la unidad deben estar publicados.',
        },
      ]);
      await seed(
        `UPDATE criterika.niveles SET estado='PUBLICADO' WHERE id='${id(0x201)}'`,
      );
      const ena = await send('post', `/${id(0x200)}/enable`, {
        match: '"v3"',
        body: { motivo: 'Revisión concluida, se reactiva.' },
      }).expect(200);
      expect(ena.body).toMatchObject({
        estado: 'PUBLICADO',
        version: 4,
        advertencias: [],
      });
      const motives = (
        await operator.query(
          'SELECT motivo FROM criterika.eventos_auditoria WHERE recurso_id=$1 AND motivo IS NOT NULL ORDER BY ocurrido_en',
          [id(0x200)],
        )
      ).rows.map((r) => r.motivo);
      expect(motives).toEqual([
        'Publicación inicial completa.',
        'Se retira para revisión.',
        'Revisión concluida, se reactiva.',
      ]);
    });

    it.each([
      [
        'un nivel',
        "UPDATE criterika.niveles SET estado='BORRADOR',revision_publicada_id=NULL WHERE id=$1",
        0x201,
        'LEVEL_NOT_PUBLISHED',
      ],
      [
        'la carta',
        "UPDATE criterika.cartas SET estado='BORRADOR' WHERE id=$1",
        0x203,
        'CARD_NOT_PUBLISHED',
      ],
    ])(
      'publicar espera a que termine el cambio de %s y revalida con lo confirmado',
      async (_name, sql, target, code) => {
        await seedComplete(0x200, 1);
        const lock = await holder(sql, [id(target)]);
        let result: request.Response;
        try {
          const pending = send('post', `/${id(0x200)}/publish`, {
            match: '"v1"',
            body: reason,
          }).then((r) => r);
          await waitUntilBlocked();
          await lock.release();
          result = await pending;
        } finally {
          await lock.release(false).catch(() => undefined);
        }
        expect(result.status).toBe(422);
        expect(result.body.errors.map((e: { code: string }) => e.code)).toEqual(
          [code],
        );
        expect((await read(`/${id(0x200)}`)).body.estado).toBe('BORRADOR');
      },
    );

    it('eliminar: borrador sin uso se borra con sus hijos y programa los medios huérfanos; la repetición no repite el efecto', async () => {
      await seedUnit(0x100, { orden: 1 });
      await seedLevel(0x101, 0x100, { orden: 1 });
      await seedCard(0x103, 0x100, 'BORRADOR', 0x900);
      await seed(
        `INSERT INTO criterika.actividades(id,nivel_id,en_borrador,posicion_borrador,tipo_borrador,instrucciones_borrador) VALUES ('${id(0x104)}','${id(0x101)}',true,1,'PREGUNTAS','Instrucciones')`,
      );
      const key = KEY();
      const before = Date.now();
      const first = await send('delete', `/${id(0x100)}`, {
        key,
        match: '"v1"',
      });
      expect(first.status).toBe(204);
      expect(first.headers['idempotency-replayed']).toBe('false');
      for (const table of ['unidades', 'niveles', 'cartas', 'actividades'])
        expect(
          await count(`SELECT count(*)::int AS n FROM criterika.${table}`),
          table,
        ).toBe(0);
      const media = (
        await operator.query(
          'SELECT estado,eliminar_despues_de FROM criterika.archivos WHERE id=$1',
          [id(0x900)],
        )
      ).rows[0];
      expect(media.estado).toBe('PENDIENTE_BORRADO');
      expect(media.eliminar_despues_de.getTime()).toBeGreaterThan(
        before + 23 * 3_600_000,
      );
      expect(media.eliminar_despues_de.getTime()).toBeLessThan(
        Date.now() + 25 * 3_600_000,
      );
      const replay = await send('delete', `/${id(0x100)}`, {
        key,
        match: '"v1"',
      });
      expect(replay.status).toBe(204);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect((await read(`/${id(0x100)}`)).status).toBe(404);
    });

    it('eliminar: una unidad publicada, con estructura fijada o con un nivel publicado es 409 y conserva todo', async () => {
      await seedUnit(0x100, { orden: 1, estado: 'PUBLICADO' });
      await seedUnit(0x110, { orden: 2, fijada: true });
      await seedUnit(0x120, { orden: 3 });
      await seedLevel(0x121, 0x120, { orden: 1, estado: 'PUBLICADO' });
      await seedUnit(0x130, { orden: 4 });
      await seedCard(0x131, 0x130, 'PUBLICADO');
      const keysBefore = await keys();
      for (const n of [0x100, 0x110, 0x120, 0x130]) {
        const r = await send('delete', `/${id(n)}`, { match: '"v1"' });
        expect(r.status, String(n)).toBe(409);
        expect(r.body.code).toBe('STATE_CONFLICT');
      }
      expect(await unitsCount()).toBe(4);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.niveles'),
      ).toBe(1);
      expect(await keys()).toBe(keysBefore);
      expect(
        (await send('delete', `/${id(0x100)}`, { match: '"v7"' })).status,
      ).toBe(412);
      expect((await send('delete', `/${id(0x100)}`)).status).toBe(428);
    });

    it('sin sesión administrativa o con sesión de jugador: 401 con Bearer y sin efectos', async () => {
      for (const token of ['basura', playerToken]) {
        const r = await send('post', '', {
          token,
          body: { nombre: 'X', descripcion: 'Y' },
        });
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect((await read('', token)).status).toBe(401);
      }
      expect(await unitsCount()).toBe(0);
    });

    it('sesión revocada mientras la escritura espera el bloqueo de la cuenta: 401 y sin unidad, clave ni auditoría', async () => {
      const extra = await issueAdmin();
      const keysBefore = await keys();
      const auditBefore = await audits();
      const lock = await holder(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [ADMIN],
      );
      try {
        const pending = send('post', '', {
          token: extra.accessToken,
          body: { nombre: 'X', descripcion: 'Y' },
        }).then((r) => r);
        await waitUntilBlocked();
        await lock.client.query(
          'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
          [extra.sessionId],
        );
        await lock.release();
        expect((await pending).status).toBe(401);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(await unitsCount()).toBe(0);
      expect(await keys()).toBe(keysBefore);
      expect(await audits()).toBe(auditBefore);
    });
  },
);
