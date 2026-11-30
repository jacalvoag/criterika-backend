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

const integrationEnabled = process.env['ADMIN_CARDS_HTTP_TEST'] === '1';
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
  'cartas administrativas con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let playerToken: string;
    const api = '/api/v1/admin';
    type M = 'get' | 'post' | 'put';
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
    const cardVersion = async (cardId: string) =>
      (
        await one(
          'SELECT version::text AS v FROM criterika.cartas WHERE id=$1',
          [cardId],
        )
      ).v as string;
    const reset = () =>
      seed(`DELETE FROM criterika.etapas_carta; DELETE FROM criterika.cartas;
            DELETE FROM criterika.niveles; DELETE FROM criterika.unidades; DELETE FROM criterika.archivos;`);
    const seedUnit = (
      n: number,
      o: { estado?: string; orden?: number; fijada?: boolean } = {},
    ) =>
      seed(`INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado,estructura_fijada)
            VALUES ('${id(n)}','U${n}','F',${o.orden ?? 1},'${o.estado ?? 'BORRADOR'}',${o.fijada ?? false})`);
    const seedMedia = (
      n: number,
      o: { uso?: string; estado?: string; tipo?: string } = {},
    ) =>
      seed(`INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,sha256,estado)
            VALUES ('${id(n)}','prueba/${n}','${o.uso ?? 'CARTA_BASE'}','${o.tipo ?? 'image/png'}',10,decode(repeat('ab',32),'hex'),'${o.estado ?? 'ACTIVO'}')`);
    /** Four active images: the base is 0x501 and the evolutions 0x502-0x504. */
    const seedImages = async () => {
      await seedMedia(0x501);
      for (const n of [0x502, 0x503, 0x504])
        await seedMedia(n, { uso: 'EVOLUCION' });
    };
    const full = (extra: object = {}) => ({
      nombre: 'Carta de ética',
      descripcion: 'Descripción de la carta.',
      imagenBaseMediaId: id(0x501),
      evoluciones: [1, 2, 3].map((n) => ({
        etapa: n,
        imagenMediaId: id(0x501 + n),
      })),
      ...extra,
    });
    /** Creates the card of a unit through the API and returns the response. */
    const newCard = async (unit: number, body: object = full()) => {
      const r = await call('put', `/units/${id(unit)}/card`, {
        match: v(await unitVersion(unit)),
        body,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body as Record<string, any>;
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

    it('crear carta: tres etapas con precios fijos, ETag de la carta, versión de la unidad que sube, auditoría del administrador e idempotencia', async () => {
      await seedUnit(0x100);
      await seedImages();
      const key = KEY();
      const match = v(await unitVersion(0x100));
      const body = full();
      const auditBefore = await audits();
      const r = await call('put', `/units/${id(0x100)}/card`, {
        key,
        match,
        body,
      }).expect(200);
      expect(r.headers['etag']).toBe('"v1"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.body).toMatchObject({
        unidadId: id(0x100),
        nombre: 'Carta de ética',
        estado: 'BORRADOR',
        imagenBaseMediaId: id(0x501),
        tieneCambiosSinPublicar: true,
        version: 1,
      });
      expect(r.body.evoluciones).toEqual([
        {
          etapa: 1,
          imagenMediaId: id(0x502),
          habilitada: true,
          costoGemas: 150,
        },
        {
          etapa: 2,
          imagenMediaId: id(0x503),
          habilitada: true,
          costoGemas: 350,
        },
        {
          etapa: 3,
          imagenMediaId: id(0x504),
          habilitada: true,
          costoGemas: 500,
        },
      ]);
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
      const replay = await call('put', `/units/${id(0x100)}/card`, {
        key,
        match,
        body,
      }).expect(200);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.cartas'),
      ).toBe(1);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.etapas_carta'),
      ).toBe(3);
      const other = await call('put', `/units/${id(0x100)}/card`, {
        key,
        match,
        body: full({ nombre: 'Otra' }),
      });
      expect([other.status, other.body.code]).toEqual([
        409,
        'IDEMPOTENCY_KEY_REUSED',
      ]);
      const unit = (await call('get', `/units/${id(0x100)}`).expect(200)).body;
      expect(unit.cartaId).toBe(r.body.id);
    });

    it('crear carta sin imágenes: el borrador admite imágenes faltantes', async () => {
      await seedUnit(0x100);
      const r = await newCard(0x100, {
        nombre: 'Solo texto',
        descripcion: 'D',
      });
      expect(r.imagenBaseMediaId).toBeNull();
      expect(
        r.evoluciones.map((e: { imagenMediaId: unknown }) => e.imagenMediaId),
      ).toEqual([null, null, null]);
    });

    it('guardar carta: versión de unidad vieja 412, sin If-Match 428, unidad inexistente 404, forma 400, reglas 422, estructura fijada 409 y sin efectos', async () => {
      await seedUnit(0x100);
      await seedUnit(0x110, { orden: 2, fijada: true });
      await seedImages();
      const auditBefore = await audits();
      const put = (unit: string, body: object, match?: string) =>
        call('put', `/units/${unit}/card`, { match, body });
      expect((await put(id(0x100), full(), v(99))).status).toBe(412);
      expect((await put(id(0x100), full())).status).toBe(428);
      expect((await put(randomUUID(), full(), v(1))).status).toBe(404);
      expect((await put(id(0x100), { ...full(), extra: 1 }, v(1))).status).toBe(
        400,
      );
      expect((await put(id(0x100), { nombre: 'N' }, v(1))).status).toBe(400);
      expect((await put(id(0x100), full({ nombre: '  ' }), v(1))).status).toBe(
        422,
      );
      const dup = await put(
        id(0x100),
        full({
          evoluciones: [
            { etapa: 1, imagenMediaId: id(0x502) },
            { etapa: 1, imagenMediaId: id(0x503) },
          ],
        }),
        v(1),
      );
      expect(dup.status).toBe(422);
      expect(
        (
          await put(
            id(0x100),
            full({ evoluciones: [{ etapa: 4, imagenMediaId: id(0x502) }] }),
            v(1),
          )
        ).status,
      ).toBe(400);
      const locked = await put(id(0x110), full(), v(1));
      expect([locked.status, locked.body.code]).toEqual([
        409,
        'STRUCTURE_LOCKED',
      ]);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.cartas'),
      ).toBe(0);
      expect(await audits()).toBe(auditBefore);
    });

    it('imágenes del borrador: inexistente, retirada, de otro uso o no imagen son 422 con la ruta y sin efectos', async () => {
      await seedUnit(0x100);
      await seedImages();
      await seedMedia(0x601, { estado: 'REGISTRADO' });
      await seedMedia(0x602, {
        uso: 'EVIDENCIA_PRIVACIDAD',
        tipo: 'application/pdf',
      });
      const r = await call('put', `/units/${id(0x100)}/card`, {
        match: v(await unitVersion(0x100)),
        body: full({
          imagenBaseMediaId: id(0x601),
          evoluciones: [
            { etapa: 1, imagenMediaId: randomUUID() },
            { etapa: 2, imagenMediaId: id(0x501) },
            { etapa: 3, imagenMediaId: id(0x602) },
          ],
        }),
      });
      expect(r.status).toBe(422);
      expect(
        r.body.errors.map((e: { path: string; code: string }) => [
          e.path,
          e.code,
        ]),
      ).toEqual([
        ['imagenBaseMediaId', 'MEDIA_NOT_ACTIVE'],
        ['evoluciones/1/imagenMediaId', 'MEDIA_NOT_FOUND'],
        ['evoluciones/2/imagenMediaId', 'MEDIA_WRONG_USE'],
        ['evoluciones/3/imagenMediaId', 'MEDIA_NOT_IMAGE'],
      ]);
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.cartas'),
      ).toBe(0);
    });

    it('editar el borrador: misma carta, campos omitidos se conservan, evoluciones reemplaza las tres, null limpia la base y cada edición sube las versiones', async () => {
      await seedUnit(0x100);
      await seedImages();
      await seedMedia(0x505, { uso: 'EVOLUCION' });
      const created = await newCard(0x100);
      const edit = (body: object) =>
        call('put', `/units/${id(0x100)}/card`, {
          match: v(0),
          body,
        });
      const send = async (body: object) => {
        const r = await call('put', `/units/${id(0x100)}/card`, {
          match: v(await unitVersion(0x100)),
          body,
        });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return r;
      };
      void edit;
      const text = await send({
        nombre: 'Nuevo nombre',
        descripcion: 'Nueva descripción.',
      });
      expect(text.body.id).toBe(created.id);
      expect(text.body.version).toBe(2);
      expect(text.body.imagenBaseMediaId).toBe(id(0x501));
      expect(
        text.body.evoluciones.map(
          (e: { imagenMediaId: string }) => e.imagenMediaId,
        ),
      ).toEqual([id(0x502), id(0x503), id(0x504)]);
      const stages = await send({
        nombre: 'N',
        descripcion: 'D',
        evoluciones: [{ etapa: 2, imagenMediaId: id(0x505) }],
      });
      expect(
        stages.body.evoluciones.map(
          (e: { imagenMediaId: unknown }) => e.imagenMediaId,
        ),
      ).toEqual([null, id(0x505), null]);
      const cleared = await send({
        nombre: 'N',
        descripcion: 'D',
        imagenBaseMediaId: null,
      });
      expect(cleared.body.imagenBaseMediaId).toBeNull();
      expect(cleared.body.version).toBe(4);
      expect(await unitVersion(0x100)).toBe('5');
      expect(
        await count('SELECT count(*)::int AS n FROM criterika.cartas'),
      ).toBe(1);
    });

    it('editar el borrador de una unidad con estructura fijada está permitido; crear la carta no', async () => {
      await seedUnit(0x100);
      await seedImages();
      await newCard(0x100);
      await seed(
        `UPDATE criterika.unidades SET estructura_fijada=true WHERE id='${id(0x100)}'`,
      );
      const r = await call('put', `/units/${id(0x100)}/card`, {
        match: v(await unitVersion(0x100)),
        body: full({ nombre: 'Corregida' }),
      }).expect(200);
      expect(r.body.nombre).toBe('Corregida');
    });

    it('dos guardados con la misma versión de unidad: uno 200 y otro 412', async () => {
      await seedUnit(0x100);
      await seedImages();
      await newCard(0x100);
      const match = v(await unitVersion(0x100));
      const lock = await holder(
        'SELECT id FROM criterika.unidades WHERE id=$1 FOR UPDATE',
        [id(0x100)],
      );
      let results: request.Response[] = [];
      try {
        const x = call('put', `/units/${id(0x100)}/card`, {
          match,
          body: full({ nombre: 'A' }),
        }).then((r) => r);
        const y = call('put', `/units/${id(0x100)}/card`, {
          match,
          body: full({ nombre: 'B' }),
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

    it('consultas: por unidad y por identificador con ETag de la carta, 404 sin carta y 400 con identificador o parámetros inválidos', async () => {
      await seedUnit(0x100);
      await seedUnit(0x110, { orden: 2 });
      await seedImages();
      const created = await newCard(0x100);
      const byUnit = await call('get', `/units/${id(0x100)}/card`).expect(200);
      expect(byUnit.body).toEqual(created);
      expect(byUnit.headers['etag']).toBe('"v1"');
      const byId = await call('get', `/cards/${created.id}`).expect(200);
      expect(byId.body).toEqual(created);
      expect((await call('get', `/units/${id(0x110)}/card`)).status).toBe(404);
      expect((await call('get', `/units/${randomUUID()}/card`)).status).toBe(
        404,
      );
      expect((await call('get', `/cards/${randomUUID()}`)).status).toBe(404);
      expect((await call('get', '/cards/basura')).status).toBe(400);
      expect((await call('get', `/cards/${created.id}?x=1`)).status).toBe(400);
    });

    it('publicar una carta incompleta: 422 con un error por requisito y sin cambios', async () => {
      await seedUnit(0x100);
      await seedImages();
      const created = await newCard(0x100, {
        nombre: 'N',
        descripcion: 'D',
        evoluciones: [
          { etapa: 1, imagenMediaId: id(0x502) },
          { etapa: 3, imagenMediaId: id(0x502) },
        ],
      });
      const auditBefore = await audits();
      const r = await call('post', `/cards/${created.id}/publish`, {
        match: v(1),
        body: reason,
      });
      expect(r.status).toBe(422);
      expect(
        r.body.errors.map((e: { code: string; path: string }) => [
          e.code,
          e.path,
        ]),
      ).toEqual([
        ['MISSING_BASE_IMAGE', 'imagenBaseMediaId'],
        ['MISSING_EVOLUTION_IMAGE', 'evoluciones/2/imagenMediaId'],
        ['DUPLICATE_IMAGE', 'imagenes'],
      ]);
      expect(await audits()).toBe(auditBefore);
      expect((await call('get', `/cards/${created.id}`)).body.estado).toBe(
        'BORRADOR',
      );
    });

    it('publicar, corregir y volver a publicar: copia el borrador, cambia las versiones, guarda el motivo y rechaza lo que no cambió', async () => {
      await seedUnit(0x100);
      await seedImages();
      await seedMedia(0x505, { uso: 'EVOLUCION' });
      const created = await newCard(0x100);
      const unitBefore = await unitVersion(0x100);
      const pub = await call('post', `/cards/${created.id}/publish`, {
        match: v(1),
        body: { motivo: '  Primera publicación.  ' },
      }).expect(200);
      expect(pub.body).toMatchObject({
        estado: 'PUBLICADO',
        tieneCambiosSinPublicar: false,
        version: 2,
      });
      expect(pub.headers['etag']).toBe('"v2"');
      expect(BigInt(await unitVersion(0x100))).toBeGreaterThan(
        BigInt(unitBefore),
      );
      const row = await one(
        'SELECT nombre_publicado,descripcion_publicada,imagen_base_publicada_id FROM criterika.cartas WHERE id=$1',
        [created.id],
      );
      expect(row).toEqual({
        nombre_publicado: 'Carta de ética',
        descripcion_publicada: 'Descripción de la carta.',
        imagen_base_publicada_id: id(0x501),
      });
      const published = (
        await operator.query(
          'SELECT numero,imagen_publicada_id FROM criterika.etapas_carta WHERE carta_id=$1 ORDER BY numero',
          [created.id],
        )
      ).rows;
      expect(published.map((r) => r.imagen_publicada_id)).toEqual([
        id(0x502),
        id(0x503),
        id(0x504),
      ]);
      const same = await call('post', `/cards/${created.id}/publish`, {
        match: v(2),
        body: reason,
      });
      expect([same.status, same.body.code]).toEqual([409, 'STATE_CONFLICT']);
      await call('put', `/units/${id(0x100)}/card`, {
        match: v(await unitVersion(0x100)),
        body: full({
          nombre: 'Corregida',
          evoluciones: [
            { etapa: 1, imagenMediaId: id(0x505) },
            { etapa: 2, imagenMediaId: id(0x503) },
            { etapa: 3, imagenMediaId: id(0x504) },
          ],
        }),
      }).expect(200);
      const draft = (await call('get', `/cards/${created.id}`)).body;
      expect(draft).toMatchObject({
        estado: 'PUBLICADO',
        tieneCambiosSinPublicar: true,
      });
      expect(
        (
          await one(
            'SELECT nombre_publicado FROM criterika.cartas WHERE id=$1',
            [created.id],
          )
        ).nombre_publicado,
      ).toBe('Carta de ética');
      const second = await call('post', `/cards/${created.id}/publish`, {
        match: v(draft.version),
        body: { motivo: 'Se corrige el nombre y la primera imagen.' },
      }).expect(200);
      expect(second.body.tieneCambiosSinPublicar).toBe(false);
      expect(
        (
          await one(
            'SELECT nombre_publicado FROM criterika.cartas WHERE id=$1',
            [created.id],
          )
        ).nombre_publicado,
      ).toBe('Corregida');
      const motives = (
        await operator.query(
          'SELECT motivo FROM criterika.eventos_auditoria WHERE recurso_id=$1 AND motivo IS NOT NULL ORDER BY ocurrido_en',
          [created.id],
        )
      ).rows.map((r) => r.motivo);
      expect(motives).toEqual([
        'Primera publicación.',
        'Se corrige el nombre y la primera imagen.',
      ]);
      expect(
        (
          await call('post', `/cards/${created.id}/publish`, {
            match: v(1),
            body: reason,
          })
        ).status,
      ).toBe(412);
      expect(
        (await call('post', `/cards/${created.id}/publish`, { body: reason }))
          .status,
      ).toBe(428);
    });

    it('publicar revalida las imágenes: una retirada después del borrador es 422', async () => {
      await seedUnit(0x100);
      await seedImages();
      const created = await newCard(0x100);
      await seed(
        `UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO' WHERE id='${id(0x503)}'`,
      );
      const r = await call('post', `/cards/${created.id}/publish`, {
        match: v(1),
        body: reason,
      });
      expect(r.status).toBe(422);
      expect(r.body.errors).toEqual([
        expect.objectContaining({
          path: 'evoluciones/2/imagenMediaId',
          code: 'MEDIA_NOT_ACTIVE',
        }),
      ]);
      expect((await call('get', `/cards/${created.id}`)).body.estado).toBe(
        'BORRADOR',
      );
    });

    it('deshabilitar y habilitar: solo desde el estado correcto, con motivo, sin tocar lo publicado ni las adquisiciones', async () => {
      await seedUnit(0x100);
      await seedImages();
      const created = await newCard(0x100);
      const never = await call('post', `/cards/${created.id}/disable`, {
        match: v(1),
        body: reason,
      });
      expect([never.status, never.body.code]).toEqual([409, 'STATE_CONFLICT']);
      expect(
        (
          await call('post', `/cards/${created.id}/enable`, {
            match: v(1),
            body: reason,
          })
        ).status,
      ).toBe(409);
      const pub = await call('post', `/cards/${created.id}/publish`, {
        match: v(1),
        body: reason,
      }).expect(200);
      const dis = await call('post', `/cards/${created.id}/disable`, {
        match: v(pub.body.version),
        body: { motivo: 'Se retira por revisión.' },
      }).expect(200);
      expect(dis.body.estado).toBe('DESHABILITADO');
      expect(
        (
          await call('post', `/cards/${created.id}/disable`, {
            match: v(dis.body.version),
            body: reason,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await call('post', `/cards/${created.id}/publish`, {
            match: v(dis.body.version),
            body: reason,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await one(
            'SELECT imagen_base_publicada_id AS i FROM criterika.cartas WHERE id=$1',
            [created.id],
          )
        ).i,
      ).toBe(id(0x501));
      const ena = await call('post', `/cards/${created.id}/enable`, {
        match: v(dis.body.version),
        body: { motivo: 'Revisión concluida.' },
      }).expect(200);
      expect(ena.body).toMatchObject({
        estado: 'PUBLICADO',
        tieneCambiosSinPublicar: false,
      });
      expect(
        (
          await call('post', `/cards/${created.id}/enable`, {
            match: v(ena.body.version),
            body: reason,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await call('post', `/cards/${created.id}/disable`, {
            match: v(0),
            body: reason,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', `/cards/${created.id}/disable`, {
            match: v(ena.body.version),
          })
        ).status,
      ).toBe(400);
    });

    it('deshabilitar y habilitar una evolución: alterna la etapa, avisa si quedan etapas posteriores sin alcance y rechaza lo que ya está así', async () => {
      await seedUnit(0x100);
      await seedImages();
      const created = await newCard(0x100);
      const stage = (
        n: number | string,
        action: 'enable' | 'disable',
        version: number,
        body: object | undefined = reason,
      ) =>
        call('post', `/cards/${created.id}/evolutions/${n}/${action}`, {
          match: v(version),
          body,
        });
      const first = await stage(1, 'disable', 1).expect(200);
      expect(
        first.body.evoluciones.map(
          (e: { habilitada: boolean }) => e.habilitada,
        ),
      ).toEqual([false, true, true]);
      expect(first.body.version).toBe(2);
      expect(first.headers['x-admin-warning']).toBe('LATER_STAGES_UNREACHABLE');
      expect(first.headers['etag']).toBe('"v2"');
      const again = await stage(1, 'disable', 2);
      expect([again.status, again.body.code]).toEqual([409, 'STATE_CONFLICT']);
      const middle = await stage(2, 'disable', 2).expect(200);
      expect(middle.headers['x-admin-warning']).toBe(
        'LATER_STAGES_UNREACHABLE',
      );
      const last = await stage(3, 'disable', 3).expect(200);
      expect(last.headers['x-admin-warning']).toBeUndefined();
      const on = await stage(1, 'enable', 4).expect(200);
      expect(on.body.evoluciones[0].habilitada).toBe(true);
      expect(on.headers['x-admin-warning']).toBeUndefined();
      expect((await stage(1, 'enable', 5)).status).toBe(409);
      expect((await stage(2, 'disable', 5)).status).toBe(409);
      for (const bad of ['0', '4', 'x', '1.5'])
        expect((await stage(bad, 'disable', 5)).status, bad).toBe(400);
      expect((await stage(1, 'disable', 99)).status).toBe(412);
      expect(
        (
          await call('post', `/cards/${created.id}/evolutions/1/disable`, {
            body: reason,
          })
        ).status,
      ).toBe(428);
      expect((await stage(1, 'disable', 5, {})).status).toBe(400);
      expect((await call('get', `/cards/${created.id}`)).body.version).toBe(5);
    });

    it('publicar y editar el borrador a la vez se serializan: uno 200 y otro 412', async () => {
      await seedUnit(0x100);
      await seedImages();
      const created = await newCard(0x100);
      const unitMatch = v(await unitVersion(0x100));
      const lock = await holder(
        'SELECT id FROM criterika.unidades WHERE id=$1 FOR UPDATE',
        [id(0x100)],
      );
      let results: request.Response[] = [];
      try {
        const publish = call('post', `/cards/${created.id}/publish`, {
          match: v(1),
          body: reason,
        }).then((r) => r);
        const edit = call('put', `/units/${id(0x100)}/card`, {
          match: unitMatch,
          body: full({ nombre: 'Concurrente' }),
        }).then((r) => r);
        await waitUntilBlocked(2);
        await lock.release();
        results = await Promise.all([publish, edit]);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
        200, 412,
      ]);
      const row = await one(
        'SELECT estado,nombre_borrador,nombre_publicado FROM criterika.cartas WHERE id=$1',
        [created.id],
      );
      if (row.estado === 'PUBLICADO')
        expect(row.nombre_publicado).toBe(row.nombre_borrador);
    });

    it('sin sesión administrativa o con sesión de jugador: 401 con Bearer y sin efectos', async () => {
      await seedUnit(0x100);
      await seedImages();
      const created = await newCard(0x100);
      for (const token of ['basura', playerToken]) {
        for (const path of [
          `/units/${id(0x100)}/card`,
          `/cards/${created.id}`,
        ]) {
          const r = await call('get', path, { token });
          expect(r.status, path).toBe(401);
          expect(r.headers['www-authenticate']).toBe('Bearer');
        }
        const w = await call('post', `/cards/${created.id}/publish`, {
          token,
          match: v(1),
          body: reason,
        });
        expect(w.status).toBe(401);
        const p = await call('put', `/units/${id(0x100)}/card`, {
          token,
          match: v(1),
          body: full(),
        });
        expect(p.status).toBe(401);
      }
      expect((await call('get', `/cards/${created.id}`)).body.estado).toBe(
        'BORRADOR',
      );
    });

    it('sesión revocada mientras la escritura espera el bloqueo de la cuenta: 401 y sin carta, clave ni auditoría', async () => {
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
        const pending = call('put', `/units/${id(0x100)}/card`, {
          token: extra.accessToken,
          match,
          body: { nombre: 'X', descripcion: 'D' },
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
        await count('SELECT count(*)::int AS n FROM criterika.cartas'),
      ).toBe(0);
      expect(await keys()).toBe(keysBefore);
      expect(await audits()).toBe(auditBefore);
    });
  },
);
