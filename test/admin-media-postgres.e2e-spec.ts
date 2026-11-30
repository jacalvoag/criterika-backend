import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import sharp from 'sharp';
import { PostgresFileDeletionRepository } from '../src/modules/system/repositories/file-deletion.repository.js';
import { MEDIA_OBJECT_STORAGE } from '../src/modules/media/admin-media.service.js';
import type { WritableObjectStorage } from '../src/modules/system/object-storage.port.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_MEDIA_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const MOTIVO = 'Motivo suficiente de la prueba.';
const KEY = () => randomUUID();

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

describe.skipIf(!integrationEnabled)(
  'medios administrativos con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    const objects = new Map<string, { body: Buffer; type: string }>();
    const control = { failPut: false };
    const storage: WritableObjectStorage = {
      prefix: 'privacy/',
      put: async (key, body, type) => {
        if (control.failPut) throw new Error('fallo de prueba');
        if (objects.has(key)) throw new Error('existe');
        objects.set(key, { body, type });
      },
      delete: async (key) => (objects.delete(key) ? 'DELETED' : 'ABSENT'),
    };
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const api = '/api/v1/admin';
    type Call = {
      key?: string;
      body?: object;
      token?: string;
      match?: string;
    };
    const one = async (sql: string, params: unknown[] = []) =>
      (await operator.query(sql, params)).rows[0] as Record<string, any>;
    const count = async (sql: string, params: unknown[] = []) =>
      (await one(sql, params)).n as number;
    const audits = () =>
      count('SELECT count(*)::int AS n FROM criterika.eventos_auditoria');
    const keys = () =>
      count('SELECT count(*)::int AS n FROM criterika.controles_idempotencia');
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
      seed(`DELETE FROM criterika.movimientos_gemas; DELETE FROM criterika.correcciones_administrativas;
        DELETE FROM criterika.terminos_desbloqueados; DELETE FROM criterika.cartas_obtenidas;
        DELETE FROM criterika.aprobaciones_nivel; DELETE FROM criterika.intentos_nivel;
        DELETE FROM criterika.revisiones_nivel; DELETE FROM criterika.niveles; DELETE FROM criterika.unidades;
        DELETE FROM criterika.sanciones; DELETE FROM criterika.casos_revision;
        DELETE FROM criterika.solicitudes_privacidad; DELETE FROM criterika.etapas_carta; DELETE FROM criterika.cartas; DELETE FROM criterika.archivos; DELETE FROM criterika.controles_idempotencia;
        DELETE FROM criterika.auditoria_sujetos; DELETE FROM criterika.eventos_auditoria;
        DELETE FROM criterika.estados_jugador WHERE cuenta_id<>'${PLAYER}';
        DELETE FROM criterika.cuentas WHERE rol='JUGADOR' AND id<>'${PLAYER}';
        UPDATE criterika.estados_jugador SET gemas_saldo=100,xp_total=50,vidas_totales=5,proxima_regeneracion_en=NULL
         WHERE cuenta_id='${PLAYER}'`);
    const confirmIdentity = (session = adminSession, at = 'now()') =>
      operator.query(
        `UPDATE criterika.sesiones SET identidad_confirmada_en=${at} WHERE id=$1`,
        [session],
      );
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
    const waitUntilBlocked = async (atLeast = 1) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if ((await blockedCount()) >= atLeast) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('La operación nunca quedó esperando un bloqueo.');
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
      const migrated = await operator.query(
        "SELECT 1 FROM control_sql.migraciones WHERE version='0011'",
      );
      if (!migrated.rowCount)
        throw new Error('La prueba requiere la migración 0011 aplicada.');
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
         VALUES ($1,'JUGADOR','ana.prueba@example.invalid','ana.prueba@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(MEDIA_OBJECT_STORAGE)
        .useValue(storage)
        .overrideProvider(REGISTRATION_RATE_LIMITER)
        .useValue({ check: async () => ({ allowed: true as const }) })
        .compile();
      app = module.createNestApplication();
      await app.init();
      const session = await issueAdmin();
      adminToken = session.accessToken;
      adminSession = session.sessionId;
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

    beforeEach(async () => {
      await reset();
      await confirmIdentity();
    });

    const png = (w = 8, h = 6) =>
      sharp({
        create: {
          width: w,
          height: h,
          channels: 3,
          background: { r: 10, g: 120, b: 200 },
        },
      })
        .png()
        .toBuffer();
    type Up = {
      file?: Buffer | null;
      uso?: string | null;
      key?: string;
      token?: string;
      type?: string;
      extra?: Record<string, string>;
      second?: Buffer;
    };
    const upload = (o: Up = {}) => {
      const r = request(app.getHttpServer())
        .post(`${api}/media`)
        .set('Authorization', `Bearer ${o.token ?? adminToken}`)
        .set('Idempotency-Key', o.key ?? KEY());
      if (o.uso !== null) r.field('uso', o.uso ?? 'CARTA_BASE');
      for (const [k, v] of Object.entries(o.extra ?? {})) r.field(k, v);
      if (o.file !== null)
        r.attach('archivo', o.file ?? Buffer.alloc(0), {
          filename: 'x.png',
          contentType: o.type ?? 'image/png',
        });
      if (o.second)
        r.attach('archivo', o.second, {
          filename: 'y.png',
          contentType: 'image/png',
        });
      return r;
    };
    const del = (mediaId: string, o: { key?: string; token?: string } = {}) =>
      request(app.getHttpServer())
        .delete(`${api}/media/${mediaId}`)
        .set('Authorization', `Bearer ${o.token ?? adminToken}`)
        .set('Idempotency-Key', o.key ?? KEY());
    const files = () =>
      count('SELECT count(*)::int AS n FROM criterika.archivos');
    const keys2 = () => keys();
    const nothing = async () => [
      await audits(),
      await keys2(),
      await files(),
      objects.size,
    ];
    const seedMedia = (n: number, o: { uso?: string; estado?: string } = {}) =>
      seed(`INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,ancho,alto,sha256,estado)
        VALUES ('${id(n)}','privacy/media/${id(n)}','${o.uso ?? 'CARTA_BASE'}','image/png',100,8,6,decode(repeat('ab',32),'hex'),'${o.estado ?? 'ACTIVO'}')`);
    const seedCardUsing = (
      n: number,
      mediaId: number,
      column = 'imagen_base_borrador_id',
    ) =>
      seed(`INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES ('${id(n + 1)}','U','D',1,'BORRADOR');
        INSERT INTO criterika.cartas(id,unidad_id,nombre_borrador,descripcion_borrador,${column})
        VALUES ('${id(n)}','${id(n + 1)}','C','D','${id(mediaId)}')`);
    const failAudit = async <T>(run: () => Promise<T>): Promise<T> => {
      await operator.query(`
        CREATE OR REPLACE FUNCTION criterika.prueba_falla_auditoria() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo de prueba' USING ERRCODE='XX000'; END $$;
        CREATE TRIGGER prueba_falla_auditoria BEFORE INSERT ON criterika.eventos_auditoria
          FOR EACH ROW EXECUTE FUNCTION criterika.prueba_falla_auditoria();`);
      try {
        return await run();
      } finally {
        await operator.query(
          `DROP TRIGGER prueba_falla_auditoria ON criterika.eventos_auditoria;
           DROP FUNCTION criterika.prueba_falla_auditoria();`,
        );
      }
    };

    beforeEach(() => {
      objects.clear();
      control.failPut = false;
    });

    it('una sesión de jugador no es administrativa: 401 en ambas operaciones y sin efectos', async () => {
      await seedMedia(0x800);
      const before = await nothing();
      const up = await upload({ file: await png(), token: playerToken });
      expect([up.status, up.headers['www-authenticate']]).toEqual([
        401,
        'Bearer',
      ]);
      expect((await del(id(0x800), { token: playerToken })).status).toBe(401);
      expect(await nothing()).toEqual(before);
    });

    describe('cargar', () => {
      it.each([
        ['png', 'image/png'],
        ['jpeg', 'image/jpeg'],
        ['webp', 'image/webp'],
      ] as const)(
        '%s: se recodifica, se guarda privado y se registra activo con evidencia',
        async (format, type) => {
          const input = await sharp({
            create: { width: 12, height: 9, channels: 3, background: 'teal' },
          })
            .toFormat(format)
            .toBuffer();
          const r = await upload({ file: input, type, uso: 'EVOLUCION' });
          expect(r.status, JSON.stringify(r.body)).toBe(201);
          expect(r.headers['idempotency-replayed']).toBe('false');
          expect(r.headers['cache-control']).toBe('no-store');
          expect(Object.keys(r.body).sort()).toEqual([
            'alto',
            'ancho',
            'bytes',
            'creadoEn',
            'id',
            'tipoContenido',
          ]);
          expect(r.body).toMatchObject({
            tipoContenido: type,
            ancho: 12,
            alto: 9,
          });
          expect(r.body.creadoEn).toMatch(/Z$/);
          const row = await one(
            'SELECT * FROM criterika.archivos WHERE id=$1',
            [r.body.id],
          );
          expect(row).toMatchObject({
            uso: 'EVOLUCION',
            estado: 'ACTIVO',
            propietario_cuenta_id: null,
            tipo_contenido: type,
            ancho: 12,
            alto: 9,
          });
          expect(row.clave_objeto).toMatch(/^privacy\/media\/[0-9a-f-]{36}$/);
          const stored = objects.get(row.clave_objeto)!;
          expect(stored.type).toBe(type);
          expect(Number(row.bytes)).toBe(stored.body.length);
          expect(r.body.bytes).toBe(stored.body.length);
          expect(
            Buffer.compare(
              row.sha256,
              createHash('sha256').update(stored.body).digest(),
            ),
          ).toBe(0);
          expect((await sharp(stored.body).metadata()).format).toBe(format);
          expect(
            await count(
              'SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE recurso_id=$1',
              [r.body.id],
            ),
          ).toBeGreaterThan(0);
        },
      );

      it('el EXIF y los datos al final del archivo no llegan al almacenamiento', async () => {
        const jpeg = await sharp({
          create: { width: 8, height: 8, channels: 3, background: 'red' },
        })
          .jpeg()
          .withExif({ IFD0: { Copyright: 'marca-privada-de-prueba' } })
          .toBuffer();
        const r = await upload({
          file: Buffer.concat([jpeg, Buffer.from('cola-privada-de-prueba')]),
          type: 'image/jpeg',
        });
        expect(r.status).toBe(201);
        const [{ body }] = [...objects.values()];
        expect(body!.includes(Buffer.from('marca-privada-de-prueba'))).toBe(
          false,
        );
        expect(body!.includes(Buffer.from('cola-privada-de-prueba'))).toBe(
          false,
        );
      });

      it('el tipo se decide por el contenido, no por el nombre ni el tipo declarado', async () => {
        const gif = await sharp({
          create: { width: 4, height: 4, channels: 3, background: 'red' },
        })
          .gif()
          .toBuffer();
        const before = await nothing();
        const r = await upload({ file: gif, type: 'image/png' });
        expect([r.status, r.body.code]).toEqual([
          415,
          'UNSUPPORTED_MEDIA_TYPE',
        ]);
        const pdf = await upload({
          file: Buffer.from('%PDF-1.7\n1 0 obj\n'),
          type: 'image/png',
        });
        expect(pdf.status).toBe(415);
        expect(await nothing()).toEqual(before);
      });

      it('rechaza corrupto, animado, de más de 4096 y de más de 5 MiB sin dejar efectos', async () => {
        const good = await png(64, 64);
        const frames = await sharp(
          Buffer.concat([
            await sharp({
              create: { width: 8, height: 8, channels: 3, background: 'red' },
            })
              .raw()
              .toBuffer(),
            await sharp({
              create: { width: 8, height: 8, channels: 3, background: 'blue' },
            })
              .raw()
              .toBuffer(),
          ]),
          { raw: { width: 8, height: 16, channels: 3, pageHeight: 8 } },
        )
          .webp({ loop: 0, delay: [100, 100] })
          .toBuffer();
        const wide = await sharp({
          create: { width: 4097, height: 1, channels: 3, background: 'red' },
        })
          .png()
          .toBuffer();
        const huge = Buffer.concat([
          Buffer.from('89504e470d0a1a0a', 'hex'),
          Buffer.alloc(5 * 1024 * 1024),
        ]);
        const before = await nothing();
        const cases: [string, Buffer, number, string][] = [
          ['truncado', good.subarray(0, 40), 422, 'MEDIA_CORRUPT'],
          ['animado', frames, 422, 'MEDIA_ANIMATED'],
          ['ancho', wide, 422, 'MEDIA_DIMENSIONS'],
          ['grande', huge, 413, 'PAYLOAD_TOO_LARGE'],
        ];
        for (const [name, file, status, code] of cases) {
          const r = await upload({
            file,
            type: name === 'animado' ? 'image/webp' : 'image/png',
          });
          expect(r.status, name).toBe(status);
          if (status === 422)
            expect(r.body.errors[0], name).toMatchObject({
              path: 'archivo',
              code,
            });
          else expect(r.body.code, name).toBe(code);
        }
        expect(await nothing()).toEqual(before);
      });

      it('forma del formulario: archivo y uso obligatorios, un solo archivo, sin campos ajenos', async () => {
        const file = await png();
        const before = await nothing();
        const cases: [string, Up, number][] = [
          ['sin archivo', { file: null }, 400],
          ['sin uso', { file, uso: null }, 400],
          ['uso inválido', { file, uso: 'AVATAR' }, 422],
          ['campo ajeno', { file, extra: { propietario: PLAYER } }, 400],
          ['dos archivos', { file, second: file }, 400],
        ];
        for (const [name, o, status] of cases)
          expect((await upload(o)).status, name).toBe(status);
        const json = await request(app.getHttpServer())
          .post(`${api}/media`)
          .set('Authorization', `Bearer ${adminToken}`)
          .set('Idempotency-Key', KEY())
          .send({ uso: 'CARTA_BASE' });
        expect([json.status, json.body.code]).toEqual([
          415,
          'UNSUPPORTED_MEDIA_TYPE',
        ]);
        const noKey = await request(app.getHttpServer())
          .post(`${api}/media`)
          .set('Authorization', `Bearer ${adminToken}`)
          .field('uso', 'CARTA_BASE')
          .attach('archivo', file, 'x.png');
        expect(noKey.status).toBe(400);
        expect(await nothing()).toEqual(before);
      });

      it('misma clave y mismo archivo repite el resultado sin segundo binario; otro archivo o uso es conflicto', async () => {
        const file = await png();
        const key = KEY();
        const first = await upload({ file, key }).expect(201);
        const replay = await upload({ file, key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [201, 'true'],
        );
        expect(replay.body).toEqual(first.body);
        expect([await files(), objects.size]).toEqual([1, 1]);
        for (const other of [
          { file: await png(9, 9) },
          { file, uso: 'EVOLUCION' },
        ]) {
          const r = await upload({ ...other, key });
          expect([r.status, r.body.code]).toEqual([
            409,
            'IDEMPOTENCY_KEY_REUSED',
          ]);
        }
        expect([await files(), objects.size]).toEqual([1, 1]);
      });

      it('dos cargas simultáneas con la misma clave dejan un solo archivo y un solo binario', async () => {
        const file = await png();
        const key = KEY();
        const results = await Promise.all([
          upload({ file, key }),
          upload({ file, key }),
        ]);
        expect(results.map((r) => r.status)).toContain(201);
        expect([await files(), objects.size]).toEqual([1, 1]);
      });

      it('si el almacenamiento falla: 503, sin archivo, sin clave y sin evidencia', async () => {
        control.failPut = true;
        const before = await nothing();
        const r = await upload({ file: await png() });
        expect([r.status, r.body.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
        expect(await nothing()).toEqual(before);
      });

      it('si falla la auditoría: 500, ningún archivo registrado y el binario escrito se elimina', async () => {
        const before = await nothing();
        const r = await failAudit(async () => upload({ file: await png() }));
        expect(r.status).toBe(500);
        expect(await nothing()).toEqual(before);
      });
    });

    describe('eliminar', () => {
      it('sin referencias: 204, el archivo queda programado para borrado y el ciclo de retención lo toma', async () => {
        await seedMedia(0x800);
        const key = KEY();
        const r = await del(id(0x800), { key });
        expect([r.status, r.headers['idempotency-replayed']]).toEqual([
          204,
          'false',
        ]);
        expect(r.text).toBe('');
        expect(
          await one(
            'SELECT estado,eliminar_despues_de IS NOT NULL AS programado FROM criterika.archivos WHERE id=$1',
            [id(0x800)],
          ),
        ).toEqual({ estado: 'PENDIENTE_BORRADO', programado: true });
        expect(
          await count(
            'SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE recurso_id=$1',
            [id(0x800)],
          ),
        ).toBeGreaterThan(0);
        const replay = await del(id(0x800), { key });
        expect([replay.status, replay.headers['idempotency-replayed']]).toEqual(
          [204, 'true'],
        );
        const again = await del(id(0x800));
        expect([again.status, again.body.code]).toEqual([
          404,
          'RESOURCE_NOT_FOUND',
        ]);
        const client = await operator.connect();
        try {
          const due = await new PostgresFileDeletionRepository().listDue(
            client,
            new Date(Date.now() + 60_000),
            10,
          );
          expect(due).toEqual([
            { id: id(0x800), objectKey: `privacy/media/${id(0x800)}` },
          ]);
        } finally {
          client.release();
        }
      });

      it.each([
        ['borrador de carta', 'imagen_base_borrador_id'],
        ['publicada de carta', 'imagen_base_publicada_id'],
      ])(
        'en uso por la imagen %s: 409 MEDIA_IN_USE y nada cambia',
        async (_n, column) => {
          await seedMedia(0x800);
          await seedCardUsing(0x810, 0x800, column);
          const before = await nothing();
          const r = await del(id(0x800));
          expect([r.status, r.body.code]).toEqual([409, 'MEDIA_IN_USE']);
          expect(await nothing()).toEqual(before);
          expect(
            (
              await one('SELECT estado FROM criterika.archivos WHERE id=$1', [
                id(0x800),
              ])
            ).estado,
          ).toBe('ACTIVO');
        },
      );

      it('en uso por una etapa de carta: 409 MEDIA_IN_USE', async () => {
        await seedMedia(0x800);
        await seedMedia(0x801);
        await seedCardUsing(0x810, 0x801);
        await seed(
          `INSERT INTO criterika.etapas_carta(carta_id,numero,imagen_publicada_id) VALUES ('${id(0x810)}',1,'${id(0x800)}')`,
        );
        expect((await del(id(0x800))).body.code).toBe('MEDIA_IN_USE');
      });

      it('inexistente, ya borrado, avatar o evidencia de privacidad: 404; forma inválida 400; con cuerpo 400', async () => {
        await seedMedia(0x801, { estado: 'BORRADO' });
        await seedMedia(0x802, { uso: 'AVATAR' });
        await seedMedia(0x803, { uso: 'EVIDENCIA_PRIVACIDAD' });
        const before = await nothing();
        for (const target of [randomUUID(), id(0x801), id(0x802), id(0x803)]) {
          const r = await del(target);
          expect([r.status, r.body.code], target).toEqual([
            404,
            'RESOURCE_NOT_FOUND',
          ]);
        }
        expect((await del('no-uuid')).status).toBe(400);
        const body = await del(id(0x802)).send({ x: 1 });
        expect(body.status).toBe(400);
        expect(await nothing()).toEqual(before);
        expect(
          (
            await one('SELECT estado FROM criterika.archivos WHERE id=$1', [
              id(0x803),
            ])
          ).estado,
        ).toBe('ACTIVO');
      });

      it('si una tarjeta lo referencia mientras se espera el bloqueo, gana la referencia: 409', async () => {
        await seedMedia(0x800);
        const holder = await operator.connect();
        let pending: Promise<request.Response> | undefined;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM criterika.archivos WHERE id=$1 FOR SHARE',
            [id(0x800)],
          );
          pending = Promise.resolve(del(id(0x800)).then((r) => r));
          await waitUntilBlocked();
          await holder.query(
            "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios.')",
          );
          await holder.query('SET LOCAL session_replication_role=replica');
          await holder.query(
            `INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES ('${id(0x811)}','U','D',1,'BORRADOR')`,
          );
          await holder.query(
            `INSERT INTO criterika.cartas(id,unidad_id,nombre_borrador,descripcion_borrador,imagen_base_borrador_id) VALUES ('${id(0x810)}','${id(0x811)}','C','D','${id(0x800)}')`,
          );
          await holder.query('COMMIT');
        } finally {
          holder.release();
        }
        const r = await pending!;
        expect([r.status, r.body.code]).toEqual([409, 'MEDIA_IN_USE']);
        expect(
          (
            await one('SELECT estado FROM criterika.archivos WHERE id=$1', [
              id(0x800),
            ])
          ).estado,
        ).toBe('ACTIVO');
      });

      it('si falla la auditoría el archivo sigue activo y no queda clave', async () => {
        await seedMedia(0x800);
        const before = await nothing();
        const r = await failAudit(() => del(id(0x800)));
        expect(r.status).toBe(500);
        expect(await nothing()).toEqual(before);
        expect(
          (
            await one('SELECT estado FROM criterika.archivos WHERE id=$1', [
              id(0x800),
            ])
          ).estado,
        ).toBe('ACTIVO');
      });
    });
  },
);
