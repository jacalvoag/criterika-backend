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

const integrationEnabled = process.env['ADMIN_LEVELS_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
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

describe.skipIf(!integrationEnabled)(
  'niveles, actividades y tableros administrativos con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let playerToken: string;
    const api = '/api/v1/admin';
    type M = 'get' | 'post' | 'patch' | 'delete';
    const call = (
      method: M,
      path: string,
      o: { key?: string; match?: string; body?: object; token?: string } = {},
    ) => {
      let r = request(app.getHttpServer())
        [method](api + path)
        .set('Authorization', `Bearer ${o.token ?? adminToken}`);
      if (method !== 'get') r = r.set('Idempotency-Key', o.key ?? KEY());
      if (o.match) r = r.set('If-Match', o.match);
      return o.body ? r.send(o.body) : r;
    };
    const v = (n: bigint | number | string) => `"v${n}"`;
    const reason = { motivo: 'Motivo suficiente de la prueba.' };
    const one = async (sql: string, params: unknown[] = []) =>
      (await operator.query(sql, params)).rows[0] as Record<string, any>;
    const count = async (sql: string, params: unknown[] = []) =>
      (await one(sql, params)).n as number;
    const audits = () =>
      count('SELECT count(*)::int AS n FROM criterika.eventos_auditoria');
    const keys = () =>
      count('SELECT count(*)::int AS n FROM criterika.controles_idempotencia');
    const unitVersion = async (n: number) =>
      (
        await one(
          'SELECT version::text AS v FROM criterika.unidades WHERE id=$1',
          [id(n)],
        )
      ).v as string;
    const levelVersion = async (levelId: string) =>
      (
        await one(
          'SELECT version::text AS v FROM criterika.niveles WHERE id=$1',
          [levelId],
        )
      ).v as string;
    const activityVersion = async (activityId: string) =>
      (
        await one(
          'SELECT version::text AS v FROM criterika.actividades WHERE id=$1',
          [activityId],
        )
      ).v as string;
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
      seed(`DELETE FROM criterika.actividades_revision; DELETE FROM criterika.revision_terminos;
            UPDATE criterika.actividades SET generacion_aprobada_id=NULL; DELETE FROM criterika.generaciones_tablero;
            DELETE FROM criterika.actividades; DELETE FROM criterika.nivel_terminos_borrador;
            UPDATE criterika.niveles SET estado='BORRADOR',revision_publicada_id=NULL; DELETE FROM criterika.revisiones_nivel;
            DELETE FROM criterika.niveles; DELETE FROM criterika.cartas; DELETE FROM criterika.unidades;
            DELETE FROM criterika.terminos;`);
    const seedUnit = (
      n: number,
      o: { estado?: string; orden?: number; fijada?: boolean } = {},
    ) =>
      seed(`INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado,estructura_fijada)
            VALUES ('${id(n)}','U${n}','F',${o.orden ?? 1},'${o.estado ?? 'BORRADOR'}',${o.fijada ?? false})`);
    const seedTerm = (n: number, estado = 'PUBLICADO') =>
      seed(`INSERT INTO criterika.terminos(id,nombre_borrador,categoria_borrador,definicion_borrador,ejemplo_borrador,nombre_publicado,categoria_publicada,definicion_publicada,ejemplo_publicado,estado)
            VALUES ('${id(n)}','T${n}','C','D','E',${estado === 'PUBLICADO' ? "'T','C','D','E'" : 'NULL,NULL,NULL,NULL'},'${estado}')`);
    const pair = () => ({ id: randomUUID(), izquierda: 'Izq', derecha: 'Der' });
    const word = (palabra: string) => ({
      id: randomUUID(),
      palabra,
      pista: `Pista de ${palabra}`,
    });
    const bodies = {
      MEMORAMA: () => ({
        instrucciones: 'Encuentra las parejas.',
        contenido: { tipo: 'MEMORAMA', parejas: [pair(), pair()] },
        criterio: { tipo: 'MEMORAMA', erroresPorPareja: 2 },
      }),
      RELACIONAR: () => ({
        instrucciones: 'Relaciona.',
        contenido: { tipo: 'RELACIONAR', parejas: [pair(), pair()] },
        criterio: { tipo: 'RELACIONAR', erroresPermitidos: 3 },
      }),
      PREGUNTAS: () => {
        const a = randomUUID();
        return {
          instrucciones: 'Responde.',
          contenido: {
            tipo: 'PREGUNTAS',
            preguntas: [
              {
                id: randomUUID(),
                enunciado: '¿Qué es la ética?',
                opciones: [
                  { id: a, texto: 'Una disciplina' },
                  { id: randomUUID(), texto: 'Un color' },
                ],
                opcionCorrectaId: a,
                explicacion: 'Estudia la conducta.',
                pista: null,
              },
            ],
          },
          criterio: { tipo: 'PREGUNTAS', porcentajeMinimo: 80 },
        };
      },
      SOPA_LETRAS: () => ({
        instrucciones: 'Busca.',
        contenido: {
          tipo: 'SOPA_LETRAS',
          palabras: [word('Ética'), word('Norma'), word('Ley')],
          tablero: { filas: 8, columnas: 8 },
        },
        criterio: { tipo: 'SOPA_LETRAS' },
      }),
      CRUCIGRAMA: () => ({
        instrucciones: 'Completa.',
        contenido: {
          tipo: 'CRUCIGRAMA',
          palabras: [word('Ética'), word('Norma'), word('Ley')],
          tablero: { filas: 9, columnas: 9 },
        },
        criterio: {
          tipo: 'CRUCIGRAMA',
          comprobacionesIncorrectasPermitidas: 3,
        },
      }),
    } as const;
    type Kind = keyof typeof bodies;
    const newLevel = async (unit: number, nombre = 'Nivel', tipo = 'NORMAL') =>
      (
        await call('post', `/units/${id(unit)}/levels`, {
          match: v(await unitVersion(unit)),
          body: { nombre, tipo },
        }).expect(201)
      ).body as { id: string; orden: number; version: number };
    const newActivity = async (levelId: string, kind: Kind) =>
      (
        await call('post', `/levels/${levelId}/activities`, {
          match: v(await levelVersion(levelId)),
          body: bodies[kind](),
        }).expect(201)
      ).body as {
        id: string;
        posicion: number;
        version: number;
        contenido: any;
      };
    const expectStatus = async (
      pending: Promise<request.Response>,
      status: number,
    ) => {
      const r = await pending;
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      return r;
    };
    const generate = async (activityId: string) =>
      call('post', `/activities/${activityId}/board-generations`, {
        match: v(await activityVersion(activityId)),
      });
    const approve = async (activityId: string, generacionId: string) =>
      call('post', `/activities/${activityId}/board-approval`, {
        match: v(await activityVersion(activityId)),
        body: { generacionId },
      });
    /** A level whose draft satisfies every publication rule. */
    const readyLevel = async (unit = 0x100) => {
      await seedUnit(unit);
      const level = await newLevel(unit);
      await newActivity(level.id, 'MEMORAMA');
      await newActivity(level.id, 'PREGUNTAS');
      const board = await newActivity(level.id, 'SOPA_LETRAS');
      const generated = await expectStatus(generate(board.id), 201);
      await expectStatus(approve(board.id, generated.body.id), 200);
      return { level, board, unit };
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

    it('crear nivel: al final como borrador, ETag del nivel, versión de unidad que sube, auditoría del administrador e idempotencia', async () => {
      await seedUnit(0x100);
      const key = KEY();
      const match = v(await unitVersion(0x100));
      const body = { nombre: 'Primero', tipo: 'NORMAL' };
      const auditBefore = await audits();
      const r = await call('post', `/units/${id(0x100)}/levels`, {
        key,
        match,
        body,
      }).expect(201);
      expect(r.headers['etag']).toBe('"v1"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.body).toMatchObject({
        unidadId: id(0x100),
        nombre: 'Primero',
        orden: 1,
        estado: 'BORRADOR',
        tieneCambiosSinPublicar: true,
        terminosIds: [],
        actividadesBorrador: [],
        revisionPublicada: null,
        version: 1,
      });
      expect(await unitVersion(0x100)).toBe('2');
      const events = (
        await operator.query(
          'SELECT actor_tipo,administrador_id FROM criterika.eventos_auditoria WHERE recurso_id=$1',
          [r.body.id],
        )
      ).rows;
      expect(events).toEqual([
        { actor_tipo: 'ADMINISTRADOR', administrador_id: ADMIN },
      ]);
      expect(await audits()).toBeGreaterThan(auditBefore);
      const replay = await call('post', `/units/${id(0x100)}/levels`, {
        key,
        match,
        body,
      }).expect(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.niveles'),
      ).toBe(1);
      const other = await call('post', `/units/${id(0x100)}/levels`, {
        key,
        match,
        body: { ...body, nombre: 'Otro' },
      });
      expect(other.status).toBe(409);
      expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const second = await newLevel(0x100, 'Segundo');
      expect(second.orden).toBe(2);
    });

    it('crear nivel: versión de unidad vieja 412, sin If-Match 428, unidad inexistente 404, estructura fijada 409 STRUCTURE_LOCKED y unidad publicada 409', async () => {
      await seedUnit(0x100);
      await seedUnit(0x110, { orden: 2, fijada: true });
      await seedUnit(0x120, { orden: 3, estado: 'PUBLICADO' });
      const body = { nombre: 'N', tipo: 'NORMAL' };
      const auditBefore = await audits();
      expect(
        (
          await call('post', `/units/${id(0x100)}/levels`, {
            match: v(99),
            body,
          })
        ).status,
      ).toBe(412);
      expect(
        (await call('post', `/units/${id(0x100)}/levels`, { body })).status,
      ).toBe(428);
      expect(
        (
          await call('post', `/units/${randomUUID()}/levels`, {
            match: v(1),
            body,
          })
        ).status,
      ).toBe(404);
      const locked = await call('post', `/units/${id(0x110)}/levels`, {
        match: v(1),
        body,
      });
      expect([locked.status, locked.body.code]).toEqual([
        409,
        'STRUCTURE_LOCKED',
      ]);
      const published = await call('post', `/units/${id(0x120)}/levels`, {
        match: v(1),
        body,
      });
      expect([published.status, published.body.code]).toEqual([
        409,
        'STATE_CONFLICT',
      ]);
      expect(
        (
          await call('post', `/units/${id(0x100)}/levels`, {
            match: v(1),
            body: { nombre: 'N' },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', `/units/${id(0x100)}/levels`, {
            match: v(1),
            body: { nombre: ' ', tipo: 'NORMAL' },
          })
        ).status,
      ).toBe(422);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.niveles'),
      ).toBe(0);
      expect(await audits()).toBe(auditBefore);
    });

    it('listar niveles: orden, ETag de la unidad y 404', async () => {
      await seedUnit(0x100);
      const a = await newLevel(0x100, 'A');
      const b = await newLevel(0x100, 'B');
      const r = await call('get', `/units/${id(0x100)}/levels`).expect(200);
      expect(r.body.items.map((l: { id: string }) => l.id)).toEqual([
        a.id,
        b.id,
      ]);
      expect(r.body.version).toBe(Number(await unitVersion(0x100)));
      expect(r.headers['etag']).toBe(v(r.body.version));
      expect((await call('get', `/units/${randomUUID()}/levels`)).status).toBe(
        404,
      );
      expect((await call('get', '/units/basura/levels')).status).toBe(400);
    });

    it('reordenar niveles: conserva las posiciones, responde con el listado, repite sin efecto y rechaza versión vieja, conjunto incompleto y unidad fijada', async () => {
      await seedUnit(0x100);
      const a = await newLevel(0x100, 'A');
      const b = await newLevel(0x100, 'B');
      const c = await newLevel(0x100, 'C');
      const match = v(await unitVersion(0x100));
      const key = KEY();
      const ids = [c.id, a.id, b.id];
      const r = await call('post', `/units/${id(0x100)}/levels/order`, {
        key,
        match,
        body: { idsOrdenados: ids },
      }).expect(200);
      expect(
        r.body.items.map((l: { id: string; orden: number }) => [l.id, l.orden]),
      ).toEqual([
        [c.id, 1],
        [a.id, 2],
        [b.id, 3],
      ]);
      expect(r.headers['etag']).toBe(v(r.body.version));
      const replay = await call('post', `/units/${id(0x100)}/levels/order`, {
        key,
        match,
        body: { idsOrdenados: ids },
      }).expect(200);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      const fresh = v(await unitVersion(0x100));
      expect(
        (
          await call('post', `/units/${id(0x100)}/levels/order`, {
            match,
            body: { idsOrdenados: ids },
          })
        ).status,
      ).toBe(412);
      const partial = await call('post', `/units/${id(0x100)}/levels/order`, {
        match: fresh,
        body: { idsOrdenados: [a.id, b.id] },
      });
      expect(partial.status).toBe(422);
      expect(partial.body.errors.map((e: { code: string }) => e.code)).toEqual([
        'MISSING_IDS',
      ]);
      await seed(
        `UPDATE criterika.unidades SET estructura_fijada=true WHERE id='${id(0x100)}'`,
      );
      const locked = await call('post', `/units/${id(0x100)}/levels/order`, {
        match: fresh,
        body: { idsOrdenados: [a.id, b.id, c.id] },
      });
      expect([locked.status, locked.body.code]).toEqual([
        409,
        'STRUCTURE_LOCKED',
      ]);
    });

    it('dos reordenaciones de niveles con la misma versión: una 200 y la otra 412', async () => {
      await seedUnit(0x100);
      const a = await newLevel(0x100, 'A');
      const b = await newLevel(0x100, 'B');
      const match = v(await unitVersion(0x100));
      const lock = await holder(
        'SELECT id FROM criterika.unidades WHERE id=$1 FOR UPDATE',
        [id(0x100)],
      );
      let results: request.Response[] = [];
      try {
        const x = call('post', `/units/${id(0x100)}/levels/order`, {
          match,
          body: { idsOrdenados: [b.id, a.id] },
        }).then((r) => r);
        const y = call('post', `/units/${id(0x100)}/levels/order`, {
          match,
          body: { idsOrdenados: [a.id, b.id] },
        }).then((r) => r);
        await waitUntilBlocked(2);
        await lock.release();
        results = await Promise.all([x, y]);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
        200, 412,
      ]);
    });

    it('editar nivel: nombre, tipo y términos publicados; término no publicado 422; tipo en unidad fijada 409; versión que sube una vez', async () => {
      await seedUnit(0x100);
      await seedTerm(0x201);
      await seedTerm(0x202, 'BORRADOR');
      const level = await newLevel(0x100);
      const r = await call('patch', `/levels/${level.id}`, {
        match: v(1),
        body: {
          nombre: 'Renombrado',
          tipo: 'FINAL_UNIDAD',
          terminosIds: [id(0x201)],
        },
      }).expect(200);
      expect(r.body).toMatchObject({
        nombre: 'Renombrado',
        tipo: 'FINAL_UNIDAD',
        terminosIds: [id(0x201)],
        version: 2,
      });
      expect(
        (
          await call('patch', `/levels/${level.id}`, {
            match: v(1),
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(412);
      expect(
        (await call('patch', `/levels/${level.id}`, { body: { nombre: 'X' } }))
          .status,
      ).toBe(428);
      expect(
        (await call('patch', `/levels/${level.id}`, { match: v(2), body: {} }))
          .status,
      ).toBe(400);
      const bad = await call('patch', `/levels/${level.id}`, {
        match: v(2),
        body: { terminosIds: [id(0x202), randomUUID()] },
      });
      expect(bad.status).toBe(422);
      expect(bad.body.errors.map((e: { code: string }) => e.code)).toEqual([
        'TERM_NOT_PUBLISHED',
        'TERM_NOT_PUBLISHED',
      ]);
      expect(
        (await call('get', `/levels/${level.id}`)).body.terminosIds,
      ).toEqual([id(0x201)]);
      await seed(
        `UPDATE criterika.unidades SET estructura_fijada=true WHERE id='${id(0x100)}'`,
      );
      const locked = await call('patch', `/levels/${level.id}`, {
        match: v(2),
        body: { tipo: 'NORMAL' },
      });
      expect([locked.status, locked.body.code]).toEqual([
        409,
        'STRUCTURE_LOCKED',
      ]);
      await call('patch', `/levels/${level.id}`, {
        match: v(2),
        body: { nombre: 'Aún editable' },
      }).expect(200);
    });

    it('eliminar nivel: borrador con actividades y tablero se borra por completo; publicado alguna vez o de unidad fijada es 409; la repetición es 204', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const board = await newActivity(level.id, 'SOPA_LETRAS');
      const generated = await expectStatus(generate(board.id), 201);
      await expectStatus(approve(board.id, generated.body.id), 200);
      const key = KEY();
      const match = v(await levelVersion(level.id));
      const r = await call('delete', `/levels/${level.id}`, { key, match });
      expect(r.status).toBe(204);
      for (const t of ['niveles', 'actividades', 'generaciones_tablero'])
        expect(
          await count(`SELECT count(*)::int AS n FROM criterika.${t}`),
          t,
        ).toBe(0);
      const replay = await call('delete', `/levels/${level.id}`, {
        key,
        match,
      });
      expect([replay.status, replay.headers['idempotency-replayed']]).toEqual([
        204,
        'true',
      ]);
      const kept = await readyLevel(0x300);
      await call('post', `/levels/${kept.level.id}/publish`, {
        match: v(await levelVersion(kept.level.id)),
        body: reason,
      }).expect(200);
      const published = await call('delete', `/levels/${kept.level.id}`, {
        match: v(await levelVersion(kept.level.id)),
      });
      expect([published.status, published.body.code]).toEqual([
        409,
        'STATE_CONFLICT',
      ]);
    });

    describe('eliminar unidad en borrador con tableros', () => {
      const childTables = [
        'niveles',
        'actividades',
        'generaciones_tablero',
        'nivel_terminos_borrador',
      ];
      const childRows = async () => {
        const out: Record<string, number> = {};
        for (const t of childTables)
          out[t] = await count(`SELECT count(*)::int AS n FROM criterika.${t}`);
        return out;
      };
      /** Two levels: approved and unapproved candidates, plus a retired activity. */
      const draftWithBoards = async () => {
        const { level, board, unit } = await readyLevel(0x100);
        const second = await newLevel(unit, 'Segundo');
        const crossword = await newActivity(second.id, 'CRUCIGRAMA');
        const approvedCrossword = await expectStatus(
          generate(crossword.id),
          201,
        );
        await expectStatus(
          approve(crossword.id, approvedCrossword.body.id),
          200,
        );
        // A candidate that is never approved, and a newer one that replaces the approval.
        await expectStatus(generate(crossword.id), 201);
        const retired = await newActivity(second.id, 'SOPA_LETRAS');
        const retiredBoard = await expectStatus(generate(retired.id), 201);
        await expectStatus(approve(retired.id, retiredBoard.body.id), 200);
        await call('delete', `/activities/${retired.id}`, {
          match: v(await activityVersion(retired.id)),
        }).expect(204);
        return { level, board, unit, second };
      };

      it('una unidad sin publicar con tablero aprobado se elimina con 204 y sin filas hijas', async () => {
        const { unit } = await draftWithBoards();
        expect(
          await count(
            'SELECT count(*)::int AS n FROM criterika.actividades WHERE generacion_aprobada_id IS NOT NULL',
          ),
        ).toBeGreaterThan(0);
        const key = KEY();
        const match = v(await unitVersion(unit));
        const r = await call('delete', `/units/${id(unit)}`, { key, match });
        expect(r.status, JSON.stringify(r.body)).toBe(204);
        expect(await childRows()).toEqual({
          niveles: 0,
          actividades: 0,
          generaciones_tablero: 0,
          nivel_terminos_borrador: 0,
        });
        expect(
          await count('SELECT count(*)::int AS n FROM criterika.unidades'),
        ).toBe(0);
        const auditsAfter = await audits();
        const replay = await call('delete', `/units/${id(unit)}`, {
          key,
          match,
        });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [204, 'true'],
        );
        expect(await audits()).toBe(auditsAfter);
      });

      it('versión antigua: 412 y la unidad con sus tableros queda intacta', async () => {
        const { unit } = await draftWithBoards();
        const before = await childRows();
        const stale = await call('delete', `/units/${id(unit)}`, {
          match: v(1),
        });
        expect(stale.status).toBe(412);
        expect(await childRows()).toEqual(before);
        expect(
          await count('SELECT count(*)::int AS n FROM criterika.unidades'),
        ).toBe(1);
      });

      it('con un nivel publicado: 409 y se conservan los tableros', async () => {
        const { level, unit } = await draftWithBoards();
        await call('post', `/levels/${level.id}/publish`, {
          match: v(await levelVersion(level.id)),
          body: reason,
        }).expect(200);
        const before = await childRows();
        const r = await call('delete', `/units/${id(unit)}`, {
          match: v(await unitVersion(unit)),
        });
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(await childRows()).toEqual(before);
      });

      it('un fallo en un paso intermedio revierte hijos, auditoría y clave', async () => {
        const { unit } = await draftWithBoards();
        const before = await childRows();
        const approvedBefore = await count(
          'SELECT count(*)::int AS n FROM criterika.actividades WHERE generacion_aprobada_id IS NOT NULL',
        );
        const auditsBefore = await audits();
        const keysBefore = await keys();
        await operator.query(`
          CREATE OR REPLACE FUNCTION criterika.prueba_falla_borrado() RETURNS trigger
            LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo de prueba' USING ERRCODE='XX000'; END $$;
          CREATE TRIGGER prueba_falla_borrado BEFORE DELETE ON criterika.niveles
            FOR EACH ROW EXECUTE FUNCTION criterika.prueba_falla_borrado();`);
        try {
          const r = await call('delete', `/units/${id(unit)}`, {
            match: v(await unitVersion(unit)),
          });
          expect(r.status).toBe(500);
        } finally {
          await operator.query(
            `DROP TRIGGER prueba_falla_borrado ON criterika.niveles;
             DROP FUNCTION criterika.prueba_falla_borrado();`,
          );
        }
        expect(await childRows()).toEqual(before);
        expect(
          await count(
            'SELECT count(*)::int AS n FROM criterika.actividades WHERE generacion_aprobada_id IS NOT NULL',
          ),
        ).toBe(approvedBefore);
        expect(await audits()).toBe(auditsBefore);
        expect(await keys()).toBe(keysBefore);
      });
    });

    it('cambiar el tipo de una actividad exige enviar contenido y criterio juntos del mismo tipo', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const activity = await newActivity(level.id, 'MEMORAMA');
      const target = bodies.RELACIONAR();
      const alone = await call('patch', `/activities/${activity.id}`, {
        match: v(activity.version),
        body: { contenido: target.contenido },
      });
      expect([alone.status, alone.body.errors[0].code]).toEqual([
        422,
        'TYPE_MISMATCH',
      ]);
      const mixed = await call('patch', `/activities/${activity.id}`, {
        match: v(activity.version),
        body: {
          contenido: target.contenido,
          criterio: bodies.MEMORAMA().criterio,
        },
      });
      expect([mixed.status, mixed.body.errors[0].code]).toEqual([
        422,
        'TYPE_MISMATCH',
      ]);
      const both = await call('patch', `/activities/${activity.id}`, {
        match: v(activity.version),
        body: { contenido: target.contenido, criterio: target.criterio },
      });
      expect(both.status, JSON.stringify(both.body)).toBe(200);
      expect(both.body.contenido.tipo).toBe('RELACIONAR');
    });

    it('crear actividades de los cinco tipos: posiciones al final, versión del nivel que sube y contenido con soluciones para el administrador', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const made: {
        id: string;
        posicion: number;
        version: number;
        contenido: any;
      }[] = [];
      for (const kind of [
        'MEMORAMA',
        'RELACIONAR',
        'PREGUNTAS',
        'SOPA_LETRAS',
        'CRUCIGRAMA',
      ] as Kind[])
        made.push(await newActivity(level.id, kind));
      expect(made.map((a) => a.posicion)).toEqual([1, 2, 3, 4, 5]);
      expect(made.every((a) => a.version === 1)).toBe(true);
      expect(await levelVersion(level.id)).toBe('6');
      const list = await call('get', `/levels/${level.id}/activities`).expect(
        200,
      );
      expect(list.headers['etag']).toBe(v(6));
      expect(list.body.items.map((a: { id: string }) => a.id)).toEqual(
        made.map((a) => a.id),
      );
      const question = list.body.items[2].contenido.preguntas[0];
      expect(question.opciones.map((o: { id: string }) => o.id)).toContain(
        question.opcionCorrectaId,
      );
      const detail = await call('get', `/activities/${made[2].id}`).expect(200);
      expect(detail.headers['etag']).toBe('"v1"');
      expect(detail.body.generacion).toBeNull();
      const levelView = (await call('get', `/levels/${level.id}`).expect(200))
        .body;
      expect(levelView.actividadesBorrador).toHaveLength(5);
      expect((await call('get', `/activities/${randomUUID()}`)).status).toBe(
        404,
      );
      expect(
        (await call('get', `/levels/${randomUUID()}/activities`)).status,
      ).toBe(404);
    });

    it('crear actividad: forma incorrecta 400, reglas 422 con ruta y código, versión de nivel vieja 412 y sin efectos', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const match = v(await levelVersion(level.id));
      const auditBefore = await audits();
      const wrong = bodies.MEMORAMA() as any;
      wrong.extra = 1;
      expect(
        (
          await call('post', `/levels/${level.id}/activities`, {
            match,
            body: wrong,
          })
        ).status,
      ).toBe(400);
      const mismatch = {
        ...bodies.MEMORAMA(),
        criterio: { tipo: 'PREGUNTAS', porcentajeMinimo: 80 },
      };
      const m = await call('post', `/levels/${level.id}/activities`, {
        match,
        body: mismatch,
      });
      expect(m.status).toBe(422);
      expect(m.body.errors).toEqual([
        {
          path: 'criterio/tipo',
          code: 'TYPE_MISMATCH',
          message: expect.any(String),
        },
      ]);
      const dup = bodies.MEMORAMA() as any;
      dup.contenido.parejas[1].id = dup.contenido.parejas[0].id;
      expect(
        (
          await call('post', `/levels/${level.id}/activities`, {
            match,
            body: dup,
          })
        ).body.errors[0].code,
      ).toBe('DUPLICATE_IDS');
      expect(
        (
          await call('post', `/levels/${level.id}/activities`, {
            match: v(99),
            body: bodies.MEMORAMA(),
          })
        ).status,
      ).toBe(412);
      expect(
        (
          await call('post', `/levels/${randomUUID()}/activities`, {
            match,
            body: bodies.MEMORAMA(),
          })
        ).status,
      ).toBe(404);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.actividades'),
      ).toBe(0);
      expect(await audits()).toBe(auditBefore);
    });

    it('editar actividad: reemplaza campos, sube su versión y la del nivel; cambiar palabras invalida el tablero aprobado y cambiar una pista no', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const board = await newActivity(level.id, 'SOPA_LETRAS');
      const generated = await expectStatus(generate(board.id), 201);
      const approved = await expectStatus(
        approve(board.id, generated.body.id),
        200,
      );
      expect(approved.body.generacion).toMatchObject({
        id: generated.body.id,
        aprobada: true,
      });
      const levelBefore = await levelVersion(level.id);
      const content = approved.body.contenido;
      const clue = structuredClone(content);
      clue.palabras[0].pista = 'Otra pista';
      const afterClue = await call('patch', `/activities/${board.id}`, {
        match: v(approved.body.version),
        body: { contenido: clue },
      }).expect(200);
      expect(afterClue.body.generacion).toMatchObject({
        id: generated.body.id,
        aprobada: true,
      });
      expect(BigInt(await levelVersion(level.id))).toBeGreaterThan(
        BigInt(levelBefore),
      );
      const words = structuredClone(content);
      words.palabras[0].palabra = 'Moral';
      const afterWords = await call('patch', `/activities/${board.id}`, {
        match: v(afterClue.body.version),
        body: { contenido: words },
      }).expect(200);
      expect(afterWords.body.generacion).toBeNull();
      expect(afterWords.body.version).toBe(afterClue.body.version + 1);
      expect(
        (
          await one(
            'SELECT generacion_aprobada_id AS g FROM criterika.actividades WHERE id=$1',
            [board.id],
          )
        ).g,
      ).toBeNull();
      const stale = await approve(board.id, generated.body.id);
      expect([stale.status, stale.body.code]).toEqual([409, 'STATE_CONFLICT']);
      const type = await call('patch', `/activities/${board.id}`, {
        match: v(afterWords.body.version),
        body: { contenido: bodies.MEMORAMA().contenido },
      });
      expect(type.status).toBe(422);
      expect(type.body.errors[0].code).toBe('TYPE_MISMATCH');
      expect(
        (
          await call('patch', `/activities/${board.id}`, {
            match: v(1),
            body: { instrucciones: 'X' },
          })
        ).status,
      ).toBe(412);
    });

    it('retirar y reordenar actividades: cierra el hueco, conserva el contenido y cambia solo el borrador', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const a = await newActivity(level.id, 'MEMORAMA');
      const b = await newActivity(level.id, 'RELACIONAR');
      const c = await newActivity(level.id, 'PREGUNTAS');
      const r = await call('delete', `/activities/${b.id}`, {
        match: v(b.version),
      });
      expect(r.status).toBe(204);
      expect(
        await one(
          'SELECT en_borrador,posicion_borrador FROM criterika.actividades WHERE id=$1',
          [b.id],
        ),
      ).toEqual({ en_borrador: false, posicion_borrador: null });
      expect((await call('get', `/activities/${b.id}`)).status).toBe(404);
      const list = (
        await call('get', `/levels/${level.id}/activities`).expect(200)
      ).body;
      expect(
        list.items.map((x: { id: string; posicion: number }) => [
          x.id,
          x.posicion,
        ]),
      ).toEqual([
        [a.id, 1],
        [c.id, 2],
      ]);
      const match = v(list.version);
      const key = KEY();
      const ordered = await call(
        'post',
        `/levels/${level.id}/activities/order`,
        { key, match, body: { idsOrdenados: [c.id, a.id] } },
      ).expect(200);
      expect(ordered.body.items.map((x: { id: string }) => x.id)).toEqual([
        c.id,
        a.id,
      ]);
      expect(ordered.headers['etag']).toBe(v(ordered.body.version));
      const replay = await call(
        'post',
        `/levels/${level.id}/activities/order`,
        { key, match, body: { idsOrdenados: [c.id, a.id] } },
      ).expect(200);
      expect(replay.body).toEqual(ordered.body);
      const incomplete = await call(
        'post',
        `/levels/${level.id}/activities/order`,
        { match: v(ordered.body.version), body: { idsOrdenados: [a.id] } },
      );
      expect([incomplete.status, incomplete.body.errors[0].code]).toEqual([
        422,
        'MISSING_IDS',
      ]);
      expect(
        (
          await call('post', `/levels/${level.id}/activities/order`, {
            match,
            body: { idsOrdenados: [a.id, c.id] },
          })
        ).status,
      ).toBe(412);
    });

    it('generar tablero: BoardGeneration válido con todas las palabras, ETag nuevo de la actividad, repetición con el mismo ETag, tipos sin tablero 409 y sin disposición 422', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      for (const kind of ['SOPA_LETRAS', 'CRUCIGRAMA'] as const) {
        const activity = await newActivity(level.id, kind);
        const key = KEY();
        const match = v(activity.version);
        const r = await call(
          'post',
          `/activities/${activity.id}/board-generations`,
          { key, match },
        ).expect(201);
        expect(r.body).toMatchObject({
          actividadId: activity.id,
          tipo: kind,
          aprobada: false,
        });
        expect(r.body.cuadricula).toHaveLength(r.body.filas);
        expect(
          r.body.cuadricula.every(
            (row: string) =>
              /^[A-ZÑ#]{2,20}$/.test(row) && row.length === r.body.columnas,
          ),
        ).toBe(true);
        expect(r.body.ubicaciones).toHaveLength(3);
        expect(r.body).not.toHaveProperty('versionActividad');
        expect(r.headers['etag']).toBe(v(await activityVersion(activity.id)));
        const replay = await call(
          'post',
          `/activities/${activity.id}/board-generations`,
          { key, match },
        ).expect(201);
        expect([
          replay.headers['idempotency-replayed'],
          replay.headers['etag'],
        ]).toEqual(['true', r.headers['etag']]);
        expect(replay.body).toEqual(r.body);
        expect(
          (await call('get', `/activities/${activity.id}`)).body.generacion.id,
        ).toBe(r.body.id);
      }
      const plain = await newActivity(level.id, 'MEMORAMA');
      const no = await call(
        'post',
        `/activities/${plain.id}/board-generations`,
        { match: v(plain.version) },
      );
      expect([no.status, no.body.code]).toEqual([409, 'STATE_CONFLICT']);
      const impossible = bodies.CRUCIGRAMA() as any;
      impossible.contenido.palabras = [word('AAAA'), word('BBBB')];
      const bad = await call('post', `/levels/${level.id}/activities`, {
        match: v(await levelVersion(level.id)),
        body: impossible,
      }).expect(201);
      const none = await generate(bad.body.id);
      expect(none.status).toBe(422);
      expect(none.body.errors[0].code).toBe('BOARD_NOT_GENERATABLE');
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.generaciones_tablero WHERE actividad_id=$1',
          [bad.body.id],
        ),
      ).toBe(0);
    });

    it('aprobar tablero: solo una generación de la actividad y vigente; una nueva generación retira la aprobación; el nivel muestra el estado', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      const a = await newActivity(level.id, 'SOPA_LETRAS');
      const b = await newActivity(level.id, 'CRUCIGRAMA');
      const first = await expectStatus(generate(a.id), 201);
      const other = await expectStatus(generate(b.id), 201);
      const foreign = await approve(a.id, other.body.id);
      expect([foreign.status, foreign.body.errors[0].code]).toEqual([
        422,
        'GENERATION_UNKNOWN',
      ]);
      const unknown = await approve(a.id, randomUUID());
      expect(unknown.status).toBe(422);
      expect(
        (
          await call('post', `/activities/${a.id}/board-approval`, {
            match: v(await activityVersion(a.id)),
            body: { generacionId: 'x' },
          })
        ).status,
      ).toBe(400);
      const ok = await expectStatus(approve(a.id, first.body.id), 200);
      expect(ok.body.generacion).toMatchObject({
        id: first.body.id,
        aprobada: true,
      });
      expect(ok.headers['etag']).toBe(v(ok.body.version));
      const again = await approve(a.id, first.body.id);
      expect(again.status).toBe(409);
      const second = await expectStatus(generate(a.id), 201);
      expect(second.body.id).not.toBe(first.body.id);
      expect(
        (await call('get', `/activities/${a.id}`)).body.generacion,
      ).toMatchObject({ id: second.body.id, aprobada: false });
      const levelView = (await call('get', `/levels/${level.id}`)).body;
      expect(
        levelView.actividadesBorrador.find((x: { id: string }) => x.id === a.id)
          .generacion.aprobada,
      ).toBe(false);
    });

    it('publicar nivel incompleto: 422 con una regla por error y sin cambios', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      await newActivity(level.id, 'MEMORAMA');
      const board = await newActivity(level.id, 'SOPA_LETRAS');
      await expectStatus(generate(board.id), 201);
      const auditBefore = await audits();
      const r = await call('post', `/levels/${level.id}/publish`, {
        match: v(await levelVersion(level.id)),
        body: reason,
      });
      expect(r.status).toBe(422);
      expect(r.body.errors.map((e: { code: string }) => e.code)).toEqual([
        'TOO_FEW_ACTIVITIES',
        'BOARD_NOT_APPROVED',
      ]);
      expect(await audits()).toBe(auditBefore);
      expect((await call('get', `/levels/${level.id}`)).body).toMatchObject({
        estado: 'BORRADOR',
        revisionPublicada: null,
      });
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.revisiones_nivel',
        ),
      ).toBe(0);
    });

    it('publicar, republicar, deshabilitar y habilitar: revisiones inmutables con el tablero aprobado, motivo en la auditoría y transiciones válidas', async () => {
      await seedTerm(0x201);
      const { level, board } = await readyLevel();
      await call('patch', `/levels/${level.id}`, {
        match: v(await levelVersion(level.id)),
        body: { terminosIds: [id(0x201)] },
      }).expect(200);
      const pub = await call('post', `/levels/${level.id}/publish`, {
        match: v(await levelVersion(level.id)),
        body: { motivo: '  Primera publicación completa.  ' },
      }).expect(200);
      expect(pub.body).toMatchObject({
        estado: 'PUBLICADO',
        revisionPublicada: 1,
        tieneCambiosSinPublicar: false,
      });
      const rows = (
        await operator.query(
          'SELECT posicion,tipo,contenido FROM criterika.actividades_revision ORDER BY posicion',
        )
      ).rows;
      expect(rows.map((r) => [r.posicion, r.tipo])).toEqual([
        [1, 'MEMORAMA'],
        [2, 'PREGUNTAS'],
        [3, 'SOPA_LETRAS'],
      ]);
      expect(rows[2].contenido.distribucion).toMatchObject({
        tipo: 'SOPA_LETRAS',
        filas: 8,
        columnas: 8,
      });
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.revision_terminos',
        ),
      ).toBe(1);
      const same = await call('post', `/levels/${level.id}/publish`, {
        match: v(pub.body.version),
        body: reason,
      });
      expect([same.status, same.body.code]).toEqual([409, 'STATE_CONFLICT']);
      const clue = structuredClone(
        (await call('get', `/activities/${board.id}`)).body.contenido,
      );
      clue.palabras[0].pista = 'Pista nueva';
      await call('patch', `/activities/${board.id}`, {
        match: v(await activityVersion(board.id)),
        body: { contenido: clue },
      }).expect(200);
      const changed = (await call('get', `/levels/${level.id}`).expect(200))
        .body;
      expect(changed.tieneCambiosSinPublicar).toBe(true);
      const second = await call('post', `/levels/${level.id}/publish`, {
        match: v(changed.version),
        body: { motivo: 'Se corrige una pista del tablero.' },
      }).expect(200);
      expect(second.body).toMatchObject({
        revisionPublicada: 2,
        tieneCambiosSinPublicar: false,
      });
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.revisiones_nivel',
        ),
      ).toBe(2);
      const first = (
        await operator.query(
          "SELECT contenido FROM criterika.actividades_revision ar JOIN criterika.revisiones_nivel r ON r.id=ar.revision_id WHERE r.numero=1 AND ar.tipo='SOPA_LETRAS'",
        )
      ).rows[0];
      expect(first.contenido.palabras[0].pista).not.toBe('Pista nueva');
      const dis = await call('post', `/levels/${level.id}/disable`, {
        match: v(second.body.version),
        body: { motivo: 'Se retira para revisión.' },
      }).expect(200);
      expect(dis.body.estado).toBe('DESHABILITADO');
      expect(
        (
          await call('post', `/levels/${level.id}/disable`, {
            match: v(dis.body.version),
            body: reason,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await call('post', `/levels/${level.id}/publish`, {
            match: v(dis.body.version),
            body: reason,
          })
        ).status,
      ).toBe(409);
      const ena = await call('post', `/levels/${level.id}/enable`, {
        match: v(dis.body.version),
        body: { motivo: 'Revisión concluida, se reactiva.' },
      }).expect(200);
      expect(ena.body).toMatchObject({
        estado: 'PUBLICADO',
        revisionPublicada: 2,
      });
      expect(
        (
          await call('post', `/levels/${level.id}/enable`, {
            match: v(ena.body.version),
            body: reason,
          })
        ).status,
      ).toBe(409);
      const motives = (
        await operator.query(
          'SELECT motivo FROM criterika.eventos_auditoria WHERE recurso_id=$1 AND motivo IS NOT NULL ORDER BY ocurrido_en',
          [level.id],
        )
      ).rows.map((r) => r.motivo);
      expect(motives).toEqual([
        'Primera publicación completa.',
        'Se corrige una pista del tablero.',
        'Se retira para revisión.',
        'Revisión concluida, se reactiva.',
      ]);
    });

    it('habilitar un nivel nunca publicado es 409 y un término retirado impide publicar', async () => {
      await seedTerm(0x201);
      const { level } = await readyLevel();
      const never = await call('post', `/levels/${level.id}/enable`, {
        match: v(await levelVersion(level.id)),
        body: reason,
      });
      expect([never.status, never.body.code]).toEqual([409, 'STATE_CONFLICT']);
      await call('patch', `/levels/${level.id}`, {
        match: v(await levelVersion(level.id)),
        body: { terminosIds: [id(0x201)] },
      }).expect(200);
      await seed(
        `UPDATE criterika.terminos SET estado='BORRADOR' WHERE id='${id(0x201)}'`,
      );
      const r = await call('post', `/levels/${level.id}/publish`, {
        match: v(await levelVersion(level.id)),
        body: reason,
      });
      expect(r.status).toBe(422);
      expect(r.body.errors.map((e: { code: string }) => e.code)).toEqual([
        'TERM_NOT_PUBLISHED',
      ]);
    });

    it('publicar y editar una actividad a la vez se serializan: la revisión coincide siempre con el borrador del momento', async () => {
      const { level, board } = await readyLevel();
      const clue = structuredClone(
        (await call('get', `/activities/${board.id}`)).body.contenido,
      );
      clue.palabras[0].pista = 'Pista concurrente';
      const lock = await holder(
        'SELECT id FROM criterika.unidades WHERE id=$1 FOR UPDATE',
        [id(0x100)],
      );
      let results: request.Response[] = [];
      try {
        const publish = call('post', `/levels/${level.id}/publish`, {
          match: v(await levelVersion(level.id)),
          body: reason,
        }).then((r) => r);
        const patch = call('patch', `/activities/${board.id}`, {
          match: v(await activityVersion(board.id)),
          body: { contenido: clue },
        }).then((r) => r);
        await waitUntilBlocked(2);
        await lock.release();
        results = await Promise.all([publish, patch]);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      // Waiters wake in no fixed order. If the edit commits first it also moves
      // the level version, so the publication that carried the old version is
      // refused with 412; if the publication goes first both succeed.
      const [published, edited] = results;
      expect(edited.status).toBe(200);
      expect([200, 412]).toContain(published.status);
      const revisions = await count(
        "SELECT count(*)::int AS n FROM criterika.actividades_revision WHERE tipo='SOPA_LETRAS'",
      );
      expect(revisions).toBe(published.status === 200 ? 1 : 0);
      if (published.status === 200) {
        const frozen = (
          await one(
            "SELECT contenido->'palabras'->0->>'pista' AS pista FROM criterika.actividades_revision WHERE tipo='SOPA_LETRAS'",
          )
        ).pista;
        const draft = (
          await one(
            "SELECT contenido_borrador->'palabras'->0->>'pista' AS pista FROM criterika.actividades WHERE id=$1",
            [board.id],
          )
        ).pista;
        const view = (await call('get', `/levels/${level.id}`)).body;
        expect(view.tieneCambiosSinPublicar).toBe(frozen !== draft);
      }
    });

    it('sin sesión administrativa o con sesión de jugador: 401 con Bearer y sin efectos', async () => {
      await seedUnit(0x100);
      const level = await newLevel(0x100);
      for (const token of ['basura', playerToken]) {
        for (const [method, path] of [
          ['get', `/units/${id(0x100)}/levels`],
          ['get', `/levels/${level.id}/activities`],
          ['get', `/activities/${randomUUID()}`],
        ] as const) {
          const r = await call(method, path, { token });
          expect(r.status, path).toBe(401);
          expect(r.headers['www-authenticate']).toBe('Bearer');
        }
        const w = await call('post', `/levels/${level.id}/activities`, {
          token,
          match: v(1),
          body: bodies.MEMORAMA(),
        });
        expect(w.status).toBe(401);
      }
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.actividades'),
      ).toBe(0);
    });

    it('sesión revocada mientras la escritura espera el bloqueo de la cuenta: 401 y sin nivel, clave ni auditoría', async () => {
      await seedUnit(0x100);
      const extra = await issueAdmin();
      const keysBefore = await keys();
      const auditBefore = await audits();
      const match = v(await unitVersion(0x100));
      const lock = await holder(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [ADMIN],
      );
      try {
        const pending = call('post', `/units/${id(0x100)}/levels`, {
          token: extra.accessToken,
          match,
          body: { nombre: 'X', tipo: 'NORMAL' },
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
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.niveles'),
      ).toBe(0);
      expect(await keys()).toBe(keysBefore);
      expect(await audits()).toBe(auditBefore);
    });
  },
);
