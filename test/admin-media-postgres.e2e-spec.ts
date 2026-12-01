import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import {
  TransactionCommitUncertainError,
  TransactionRunner,
} from '../src/database/transaction-runner.js';
import sharp from 'sharp';
import { vi } from 'vitest';
import { FileDeletionService } from '../src/modules/system/file-deletion.service.js';
import { PostgresIntegralRetentionRepository } from '../src/modules/system/repositories/integral-retention.repository.js';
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
    const control: {
      failPut: boolean;
      lostAck: boolean;
      puts: number;
      beforePut?: () => Promise<void>;
      afterPut?: () => void;
    } = { failPut: false, lostAck: false, puts: 0 };
    const storage: WritableObjectStorage = {
      prefix: 'privacy/',
      put: async (key, body, type) => {
        control.puts += 1;
        await control.beforePut?.();
        if (control.failPut) throw new Error('fallo de prueba');
        if (objects.has(key)) throw new Error('existe');
        objects.set(key, { body, type });
        if (control.lostAck) throw new Error('acuse perdido');
        control.afterPut?.();
      },
      delete: async (key) => (objects.delete(key) ? 'DELETED' : 'ABSENT'),
    };
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const api = '/api/v1/admin';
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
    const stateOf = (estado: string) =>
      count(
        'SELECT count(*)::int AS n FROM criterika.archivos WHERE estado=$1',
        [estado],
      );
    /** Nothing confirmed, no reservation left open, no binary left over. */
    const settled = async () => [
      await keys(),
      await stateOf('ACTIVO'),
      await stateOf('REGISTRADO'),
      objects.size,
    ];
    const minutes = (n: number) => new Date(Date.now() + n * 60_000);
    const cycle = (at: Date) =>
      new FileDeletionService(
        new TransactionRunner(operator),
        new PostgresFileDeletionRepository(),
        storage,
      ).cycle(50, () => at);
    const sweep = async (at: Date) => {
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Barrido de prueba.')",
        );
        const n =
          await new PostgresIntegralRetentionRepository().sweepUnusedMedia(
            client,
            at,
            50,
          );
        await client.query('COMMIT');
        return n;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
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
    const failAudit = async <T>(
      run: () => Promise<T>,
      when = 'true',
    ): Promise<T> => {
      await operator.query(`
        CREATE OR REPLACE FUNCTION criterika.prueba_falla_auditoria() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo de prueba' USING ERRCODE='XX000'; END $$;
        CREATE TRIGGER prueba_falla_auditoria BEFORE INSERT ON criterika.eventos_auditoria
          FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION criterika.prueba_falla_auditoria();`);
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
      control.lostAck = false;
      control.puts = 0;
      delete control.beforePut;
      delete control.afterPut;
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
        expect([
          await stateOf('ACTIVO'),
          await stateOf('REGISTRADO'),
          objects.size,
        ]).toEqual([1, 0, 1]);
        // Each repeat reserved a row that never got a binary; the cycle clears them and keeps the confirmed file.
        const result = await cycle(minutes(10));
        expect(result.failures).toEqual([]);
        expect([
          await stateOf('ACTIVO'),
          await stateOf('BORRADO'),
          objects.size,
        ]).toEqual([1, 3, 1]);
        expect(objects.has(`privacy/media/${first.body.id}`)).toBe(true);
      });

      it('dos cargas simultáneas con la misma clave dejan un solo archivo activo y un solo binario', async () => {
        const file = await png();
        const key = KEY();
        const results = await Promise.all([
          upload({ file, key }),
          upload({ file, key }),
        ]);
        expect(results.map((r) => r.status)).toContain(201);
        expect([
          await stateOf('ACTIVO'),
          await stateOf('REGISTRADO'),
          objects.size,
        ]).toEqual([1, 0, 1]);
      });

      it('si el almacenamiento rechaza el PUT: 503, nada confirmado y la reserva queda para el ciclo', async () => {
        control.failPut = true;
        const r = await upload({ file: await png() });
        expect([r.status, r.body.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
        expect(await settled()).toEqual([0, 0, 0, 0]);
        expect(await stateOf('PENDIENTE_BORRADO')).toBe(1);
        expect((await cycle(minutes(10))).failures).toEqual([]);
        expect(await stateOf('BORRADO')).toBe(1);
      });

      it('PUT aceptado cuyo acuse se pierde: 503 y el ciclo retira el binario aunque no haya archivo confirmado', async () => {
        control.lostAck = true;
        const r = await upload({ file: await png() });
        expect(r.status).toBe(503);
        expect(await settled()).toEqual([0, 0, 0, 1]);
        const early = await cycle(minutes(1));
        expect(early.deleted + early.alreadyAbsent).toBe(0);
        expect(objects.size).toBe(1);
        const result = await cycle(minutes(10));
        expect(result.deleted).toBe(1);
        expect(await settled()).toEqual([0, 0, 0, 0]);
      });

      it('si falla la reserva (auditoría): 500, sin archivo, sin clave y sin binario', async () => {
        const before = await nothing();
        const r = await failAudit(async () => upload({ file: await png() }));
        expect(r.status).toBe(500);
        expect(await nothing()).toEqual(before);
      });

      it('si falla la confirmación de la clave tras el PUT: 500, nada confirmado y el ciclo retira el binario', async () => {
        await operator.query(`
          CREATE OR REPLACE FUNCTION criterika.prueba_falla_clave() RETURNS trigger
            LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo de prueba' USING ERRCODE='XX000'; END $$;
          CREATE TRIGGER prueba_falla_clave BEFORE UPDATE ON criterika.controles_idempotencia
            FOR EACH ROW EXECUTE FUNCTION criterika.prueba_falla_clave();`);
        let r: request.Response;
        try {
          r = await upload({ file: await png() });
        } finally {
          await operator.query(
            'DROP TRIGGER prueba_falla_clave ON criterika.controles_idempotencia; DROP FUNCTION criterika.prueba_falla_clave();',
          );
        }
        expect(r.status).toBe(500);
        expect(await settled()).toEqual([0, 0, 0, 1]);
        expect(await stateOf('PENDIENTE_BORRADO')).toBe(1);
        expect((await cycle(minutes(10))).deleted).toBe(1);
        expect(objects.size).toBe(0);
      });

      it('si la sesión vence tras escribir el binario: 401, nada confirmado y el ciclo retira el binario', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        control.afterPut = () => vi.setSystemTime(Date.now() + 9 * 3_600_000);
        let r: request.Response;
        try {
          r = await upload({ file: await png() });
        } finally {
          vi.useRealTimers();
        }
        expect(r.status).toBe(401);
        expect(await settled()).toEqual([0, 0, 0, 1]);
        expect(await stateOf('PENDIENTE_BORRADO')).toBe(1);
        expect((await cycle(minutes(10 * 60))).deleted).toBe(1);
        expect(objects.size).toBe(0);
      });

      it('si además falla la compensación, la reserva sigue abierta y el barrido la recupera', async () => {
        const r = await failAudit(
          async () => upload({ file: await png() }),
          "NEW.accion='UPDATE'",
        );
        expect(r.status).toBe(500);
        expect(await settled()).toEqual([0, 0, 1, 1]);
        const fresh = await sweep(minutes(30));
        expect([fresh, await stateOf('REGISTRADO')]).toEqual([0, 1]);
        expect(await sweep(minutes(61))).toBe(1);
        expect(await stateOf('PENDIENTE_BORRADO')).toBe(1);
        expect((await cycle(minutes(61))).deleted).toBe(1);
        expect(await settled()).toEqual([0, 0, 0, 0]);
      });

      it('COMMIT confirmado cuyo acuse se pierde: el archivo sigue activo, el reintento repite y nada se retira', async () => {
        const runner = app.get(TransactionRunner);
        const original = runner.run.bind(runner);
        const spy = vi
          .spyOn(runner, 'run')
          .mockImplementation(async (ctx, work) => {
            const result = await original(ctx, work);
            if (
              result &&
              typeof result === 'object' &&
              (result as { kind?: string }).kind === 'done'
            )
              throw new TransactionCommitUncertainError();
            return result;
          });
        const file = await png();
        const key = KEY();
        let lost: request.Response;
        try {
          lost = await upload({ file, key });
        } finally {
          spy.mockRestore();
        }
        expect(lost.status).toBe(500);
        expect([
          await stateOf('ACTIVO'),
          await stateOf('REGISTRADO'),
          objects.size,
        ]).toEqual([1, 0, 1]);
        const retry = await upload({ file, key });
        expect([retry.status, retry.headers['idempotency-replayed']]).toEqual([
          201,
          'true',
        ]);
        const confirmed = retry.body.id as string;
        expect((await cycle(minutes(10))).failures).toEqual([]);
        expect(
          await one('SELECT estado FROM criterika.archivos WHERE id=$1', [
            confirmed,
          ]),
        ).toEqual({ estado: 'ACTIVO' });
        expect([...objects.keys()]).toEqual([`privacy/media/${confirmed}`]);
      });
    });

    describe('barrido de medios sin uso', () => {
      const T0 = '2030-01-01T00:00:00Z';
      const seedAt = (
        n: number,
        o: { uso?: string; estado?: string; created?: string } = {},
      ) =>
        seed(`INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,ancho,alto,sha256,estado,creado_en)
          VALUES ('${id(n)}','privacy/media/${id(n)}','${o.uso ?? 'CARTA_BASE'}','image/png',100,8,6,decode(repeat('ab',32),'hex'),'${o.estado ?? 'ACTIVO'}','${o.created ?? T0}')`);
      const at = (ms: number) => new Date(Date.parse(T0) + ms);
      const H = 3_600_000;
      const stateById = async (n: number) =>
        (
          await one('SELECT estado FROM criterika.archivos WHERE id=$1', [
            id(n),
          ])
        ).estado;

      it('24 horas menos un instante no se barre; la frontera exacta sí', async () => {
        await seedAt(0x900);
        expect(await sweep(at(24 * H - 1))).toBe(0);
        expect(await stateById(0x900)).toBe('ACTIVO');
        expect(await sweep(at(24 * H))).toBe(1);
        expect(await stateById(0x900)).toBe('PENDIENTE_BORRADO');
      });

      it('una reserva sin confirmar se barre a la hora, no antes', async () => {
        await seedAt(0x900, { estado: 'REGISTRADO' });
        expect(await sweep(at(H - 1))).toBe(0);
        expect(await sweep(at(H))).toBe(1);
      });

      it('conserva lo referenciado por borrador, publicación o etapa, sin importar su antigüedad', async () => {
        await seedAt(0x900);
        await seedAt(0x901);
        await seedAt(0x902);
        await seedCardUsing(0x910, 0x900, 'imagen_base_borrador_id');
        await seedCardUsing(0x912, 0x901, 'imagen_base_publicada_id');
        await seed(
          `INSERT INTO criterika.etapas_carta(carta_id,numero,imagen_borrador_id) VALUES ('${id(0x910)}',1,'${id(0x902)}')`,
        );
        expect(await sweep(at(400 * 24 * H))).toBe(0);
        for (const n of [0x900, 0x901, 0x902])
          expect(await stateById(n)).toBe('ACTIVO');
      });

      it('solo toca medios de contenido: ni avatares, ni evidencia de privacidad, ni lo ya programado o borrado', async () => {
        await seedAt(0x900, { uso: 'AVATAR' });
        await seedAt(0x901, { uso: 'EVIDENCIA_PRIVACIDAD' });
        await seedAt(0x902, { estado: 'PENDIENTE_BORRADO' });
        await seedAt(0x903, { estado: 'BORRADO' });
        expect(await sweep(at(400 * 24 * H))).toBe(0);
      });

      it('una asignación concurrente gana: con la fila bloqueada se omite y después queda referenciada', async () => {
        await seedAt(0x900);
        const holder = await operator.connect();
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM criterika.archivos WHERE id=$1 FOR SHARE',
            [id(0x900)],
          );
          expect(await sweep(at(30 * H))).toBe(0);
          await holder.query(
            "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios.')",
          );
          await holder.query('SET LOCAL session_replication_role=replica');
          await holder.query(
            `INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES ('${id(0x911)}','U','D',1,'BORRADOR')`,
          );
          await holder.query(
            `INSERT INTO criterika.cartas(id,unidad_id,nombre_borrador,descripcion_borrador,imagen_base_borrador_id) VALUES ('${id(0x910)}','${id(0x911)}','C','D','${id(0x900)}')`,
          );
          await holder.query('COMMIT');
        } finally {
          holder.release();
        }
        expect(await sweep(at(30 * H))).toBe(0);
        expect(await stateById(0x900)).toBe('ACTIVO');
      });

      it('lo barrido se retira con el ciclo; un fallo físico queda pendiente y se reintenta', async () => {
        await seedAt(0x900);
        objects.set(`privacy/media/${id(0x900)}`, {
          body: Buffer.from('x'),
          type: 'image/png',
        });
        expect(await sweep(at(25 * H))).toBe(1);
        const failing = vi
          .spyOn(storage, 'delete')
          .mockRejectedValueOnce(new Error('sin servicio'));
        const first = await cycle(at(26 * H));
        failing.mockRestore();
        expect(first.failures.length).toBeGreaterThan(0);
        expect(await stateById(0x900)).toBe('PENDIENTE_BORRADO');
        expect(objects.size).toBe(1);
        const second = await cycle(at(27 * H));
        expect(second.failures).toEqual([]);
        expect(await stateById(0x900)).toBe('BORRADO');
        expect(objects.size).toBe(0);
      });

      it('lo pendiente cuenta para el estado de la tarea', async () => {
        await seedAt(0x900);
        const client = await operator.connect();
        try {
          const repo = new PostgresIntegralRetentionRepository();
          expect(await repo.pending(client, at(23 * H))).toBe(0);
          expect(await repo.pending(client, at(24 * H))).toBe(1);
        } finally {
          client.release();
        }
      });
    });

    describe('carrera entre la carga y el mantenimiento', () => {
      const RESERVE = 'Reservar la carga de un medio.';
      const reservation = async () =>
        (
          await one(
            "SELECT id FROM criterika.archivos WHERE estado='REGISTRADO'",
          )
        ).id as string;
      /** Runs `after` once the reservation is committed and before the upload continues. */
      const afterReserve = (after: () => Promise<void>) => {
        const runner = app.get(TransactionRunner);
        const original = runner.run.bind(runner);
        return vi.spyOn(runner, 'run').mockImplementation(async (ctx, work) => {
          const result = await original(ctx, work);
          if (ctx.motivo === RESERVE) await after();
          return result;
        });
      };
      const maintenance = async (at: Date) => {
        const swept = await sweep(at);
        await cycle(at);
        return swept;
      };

      it('si el mantenimiento gana antes de que la carga proteja la reserva: conflicto y ninguna escritura', async () => {
        let swept = -1;
        const spy = afterReserve(async () => {
          swept = await maintenance(minutes(61));
        });
        let r: request.Response;
        try {
          r = await upload({ file: await png() });
        } finally {
          spy.mockRestore();
        }
        expect(swept).toBe(1);
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect(control.puts).toBe(0);
        expect(objects.size).toBe(0);
        expect([await stateOf('ACTIVO'), await stateOf('REGISTRADO')]).toEqual([
          0, 0,
        ]);
        expect(await stateOf('BORRADO')).toBe(1);
      });

      it('si la carga gana: el barrido omite la reserva protegida y se confirma un solo archivo con su objeto', async () => {
        let release!: () => void;
        let reached!: () => void;
        const inPut = new Promise<void>((resolve) => (reached = resolve));
        const gate = new Promise<void>((resolve) => (release = resolve));
        control.beforePut = async () => {
          reached();
          await gate;
        };
        const pending = Promise.resolve(
          upload({ file: await png() }).then((r) => r),
        );
        await inPut;
        expect(await sweep(minutes(61))).toBe(0);
        expect(await stateOf('REGISTRADO')).toBe(1);
        release();
        const r = await pending;
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect([
          await stateOf('ACTIVO'),
          await stateOf('REGISTRADO'),
          objects.size,
          control.puts,
        ]).toEqual([1, 0, 1, 1]);
        expect([...objects.keys()]).toEqual([`privacy/media/${r.body.id}`]);
        expect(await maintenance(minutes(61))).toBe(0);
        expect(objects.size).toBe(1);
      });

      it('si la reserva deja de estar disponible mientras se espera su fila: se revalida y no se escribe', async () => {
        const holder = await operator.connect();
        let held = false;
        const spy = afterReserve(async () => {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM criterika.archivos WHERE id=$1 FOR UPDATE',
            [await reservation()],
          );
          held = true;
        });
        let pending: Promise<request.Response>;
        try {
          pending = Promise.resolve(
            upload({ file: await png() }).then((r) => r),
          );
          for (let i = 0; !held && i < 400; i++)
            await new Promise((x) => setTimeout(x, 25));
          await waitUntilBlocked();
          await holder.query(
            "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Mantenimiento de prueba.')",
          );
          await holder.query(
            "UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO',eliminar_despues_de=now() WHERE estado='REGISTRADO'",
          );
          await holder.query('COMMIT');
        } finally {
          spy.mockRestore();
          holder.release();
        }
        const r = await pending;
        expect([r.status, r.body.code]).toEqual([409, 'STATE_CONFLICT']);
        expect([control.puts, objects.size, await stateOf('ACTIVO')]).toEqual([
          0, 0, 0,
        ]);
        expect(await stateOf('PENDIENTE_BORRADO')).toBe(1);
      });

      it('si la sesión vence durante esa espera: 401, sin escritura y la reserva queda recuperable', async () => {
        const holder = await operator.connect();
        let held = false;
        const spy = afterReserve(async () => {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM criterika.archivos WHERE id=$1 FOR UPDATE',
            [await reservation()],
          );
          held = true;
        });
        vi.useFakeTimers({ toFake: ['Date'] });
        let pending: Promise<request.Response>;
        try {
          pending = Promise.resolve(
            upload({ file: await png() }).then((r) => r),
          );
          for (let i = 0; !held && i < 400; i++)
            await new Promise((x) => setTimeout(x, 25));
          await waitUntilBlocked();
          vi.setSystemTime(Date.now() + 9 * 3_600_000);
          await holder.query('COMMIT');
        } finally {
          spy.mockRestore();
          holder.release();
        }
        let r: request.Response;
        try {
          r = await pending;
        } finally {
          vi.useRealTimers();
        }
        expect(r.status).toBe(401);
        expect([control.puts, objects.size, await stateOf('ACTIVO')]).toEqual([
          0, 0, 0,
        ]);
        expect(await stateOf('PENDIENTE_BORRADO')).toBe(1);
        expect((await cycle(minutes(10 * 60))).failures).toEqual([]);
        expect(await stateOf('BORRADO')).toBe(1);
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
