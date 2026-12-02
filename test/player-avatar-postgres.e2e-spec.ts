import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import {
  MEDIA_OBJECTS,
  type MediaObjects,
} from '../src/modules/media/media-objects.port.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const integrationEnabled = process.env['AVATAR_HTTP_TEST'] === '1';

/** Players from database/fixtures/01_flujo_jugable.sql. */
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Controlled storage: the only double in this suite. */
class MemoryObjects implements MediaObjects {
  readonly prefix = 'privacy/';
  readonly objects = new Map<string, { body: Buffer; type: string }>();
  failPut = false;
  put(key: string, body: Buffer, type: string) {
    if (this.failPut) return Promise.reject(new Error('caído'));
    if (this.objects.has(key)) return Promise.reject(new Error('existe'));
    this.objects.set(key, { body: Buffer.from(body), type });
    return Promise.resolve();
  }
  read(key: string) {
    const found = this.objects.get(key);
    return found
      ? Promise.resolve(Buffer.from(found.body))
      : Promise.reject(new Error('ausente'));
  }
}

function chunk(type: string, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0);
  return Buffer.concat([head, data, crc]);
}

/** 2x1 grayscale PNG carrying a private text chunk; `shade` changes the pixels. */
function png(shade = 1) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.from('GPS\x0019.43,-99.13', 'latin1')),
    chunk('IDAT', deflateSync(Buffer.from([0, shade, shade]))),
    chunk('IEND'),
  ]);
}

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
  'avatar y medios protegidos por HTTP con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    const storage = new MemoryObjects();
    const tokens = { player: '', other: '' };

    async function issue(accountId: string) {
      return app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: accountId, requestId: randomUUID() },
          (tx) =>
            app
              .get(RegistrationPlayerSessionsService)
              .issueForNewPlayer(tx, accountId, new Date()),
        );
    }
    const server = () => app.getHttpServer();
    const put = (
      file: Buffer | null,
      options: { token?: string; key?: string | null; name?: string } = {},
    ) => {
      let call = request(server()).put('/api/v1/me/avatar');
      const token = options.token ?? tokens.player;
      if (token) call = call.set('Authorization', `Bearer ${token}`);
      if (options.key !== null)
        call = call.set('Idempotency-Key', options.key ?? randomUUID());
      return file
        ? call.attach(options.name ?? 'archivo', file, {
            filename: 'foto.jpg',
            contentType: 'image/jpeg',
          })
        : call;
    };
    const remove = (key = randomUUID(), token = tokens.player) =>
      request(server())
        .delete('/api/v1/me/avatar')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key);
    const media = (id: string, token = tokens.player) =>
      request(server())
        .get(`/api/v1/media/${id}`)
        .set('Authorization', `Bearer ${token}`);
    const me = async (token = tokens.player) =>
      (
        await request(server())
          .get('/api/v1/me')
          .set('Authorization', `Bearer ${token}`)
          .expect(200)
      ).body as { avatarMediaId: string | null; version: number };
    const fileState = async (id: string) =>
      (
        await operator.query<{ estado: string }>(
          'SELECT estado FROM criterika.archivos WHERE id=$1',
          [id],
        )
      ).rows[0]?.estado;
    const expectProblem = (
      r: request.Response,
      status: number,
      code: string,
    ) => {
      expect(r.status).toBe(status);
      expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.body.code).toBe(code);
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
      operator = new Pool({ connectionString: localOperatorUrl(), max: 2 });
      const { rows } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (rows.length !== 54)
        throw new Error('Preparar la base desechable con migración 0001.');
      await operator.query(
        'TRUNCATE ' +
          rows
            .map((r) => 'criterika."' + r.tablename.replaceAll('"', '""') + '"')
            .join(',') +
          ' CASCADE',
      );
      await seedTaskStates(operator);
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/01_flujo_jugable.sql', import.meta.url),
          'utf8',
        ),
      );
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(MEDIA_OBJECTS)
        .useValue(storage)
        .compile();
      app = module.createNestApplication();
      await app.init();
      tokens.player = (await issue(PLAYER)).accessToken;
      tokens.other = (await issue(OTHER)).accessToken;
    });

    afterAll(async () => {
      await app?.close();
      await operator?.end();
    });

    it('las tres rutas están compuestas y exigen Bearer', async () => {
      for (const call of [
        request(server())
          .put('/api/v1/me/avatar')
          .set('Idempotency-Key', randomUUID()),
        request(server())
          .delete('/api/v1/me/avatar')
          .set('Idempotency-Key', randomUUID()),
        request(server()).get(`/api/v1/media/${randomUUID()}`),
      ]) {
        const r = await call;
        expectProblem(r, 401, 'AUTHENTICATION_REQUIRED');
        expect(r.headers['www-authenticate']).toBe('Bearer');
      }
    });

    it('carga, normaliza y entrega el avatar solo a su dueño, sin claves internas', async () => {
      const before = await me();
      const key = randomUUID();
      const r = await put(png(), { key }).expect(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(Object.keys(r.body).sort()).toEqual([
        'alto',
        'ancho',
        'bytes',
        'creadoEn',
        'id',
        'tipoContenido',
      ]);
      expect(r.body).toMatchObject({
        tipoContenido: 'image/png',
        ancho: 2,
        alto: 1,
      });
      expect(JSON.stringify(r.body)).not.toContain('privacy/');
      const profile = await me();
      expect(profile.avatarMediaId).toBe(r.body.id);
      expect(profile.version).toBe(before.version + 1);

      const image = await media(r.body.id).expect(200);
      expect(image.headers['content-type']).toBe('image/png');
      expect(image.headers['cache-control']).toBe('no-store');
      expect(image.headers['x-content-type-options']).toBe('nosniff');
      expect(image.headers['content-disposition']).toBe('inline');
      expect(image.headers['x-request-id']).toMatch(UUID);
      expect(image.headers.etag).toBeUndefined();
      const bytes = image.body as Buffer;
      expect(bytes.length).toBe(r.body.bytes);
      expect(bytes.toString('latin1')).not.toContain('19.43');
      const [stored] = [...storage.objects.entries()];
      expect(stored[0]).toMatch(/^privacy\/media\/avatar\/[0-9a-f-]{36}$/);

      const foreign = await media(r.body.id, tokens.other);
      expectProblem(foreign, 404, 'RESOURCE_NOT_FOUND');
      expectProblem(await media(randomUUID()), 404, 'RESOURCE_NOT_FOUND');
      expectProblem(await media('no-es-uuid'), 400, 'INVALID_REQUEST');

      // Same intention after a lost answer: same media, no second activation.
      const again = await put(png(), { key }).expect(200);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(again.body).toEqual(r.body);
      expect((await me()).version).toBe(profile.version);
      expectProblem(await put(png(2), { key }), 409, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('reemplazar deja inaccesible el anterior y lo programa para limpieza', async () => {
      const first = (await put(png(3)).expect(200)).body as { id: string };
      const second = (await put(png(4)).expect(200)).body as { id: string };
      expect((await me()).avatarMediaId).toBe(second.id);
      expectProblem(await media(first.id), 404, 'RESOURCE_NOT_FOUND');
      expect(await fileState(first.id)).toBe('PENDIENTE_BORRADO');
      await media(second.id).expect(200);
    });

    it('retirar responde 204 idempotente y el medio deja de entregarse', async () => {
      const current = (await me()).avatarMediaId!;
      const key = randomUUID();
      const r = await remove(key).expect(204);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-request-id']).toMatch(UUID);
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.text).toBe('');
      expect((await me()).avatarMediaId).toBeNull();
      expectProblem(await media(current), 404, 'RESOURCE_NOT_FOUND');
      const replay = await remove(key).expect(204);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      await remove().expect(204);
    });

    it('validaciones: clave, tipo de cuerpo, contenido real, tamaño y campos', async () => {
      expectProblem(
        await put(png(), { key: null }),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      expectProblem(
        await request(server())
          .put('/api/v1/me/avatar')
          .set('Authorization', `Bearer ${tokens.player}`)
          .set('Idempotency-Key', randomUUID())
          .send({ archivo: 'x' }),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
      // Declared as JPEG with a .jpg name, but the content is a PDF.
      expectProblem(
        await put(Buffer.from('%PDF-1.7\n%âãÏÓ')),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
      // Cut inside the image data: the decoder cannot finish it.
      const full = png();
      const damaged = full.subarray(0, full.length - 20);
      const invalid = await put(damaged);
      expectProblem(invalid, 422, 'VALIDATION_FAILED');
      expect(invalid.body.errors).toEqual([
        expect.objectContaining({ path: 'archivo', code: 'IMAGE_INVALID' }),
      ]);
      expectProblem(await put(png(), { name: 'foto' }), 400, 'INVALID_REQUEST');
      const big = await put(Buffer.alloc(5 * 1024 * 1024 + 1, 1));
      expectProblem(big, 413, 'PAYLOAD_TOO_LARGE');
      expectProblem(
        await request(server())
          .put('/api/v1/me/avatar?x=1')
          .set('Authorization', `Bearer ${tokens.player}`)
          .set('Idempotency-Key', randomUUID())
          .attach('archivo', png(), 'a.png'),
        400,
        'INVALID_REQUEST',
      );
      expect((await me()).avatarMediaId).toBeNull();
    });

    it('fallo del almacenamiento: 503 sin cambiar el perfil', async () => {
      const before = await me();
      storage.failPut = true;
      try {
        expectProblem(await put(png(9)), 503, 'SERVICE_UNAVAILABLE');
      } finally {
        storage.failPut = false;
      }
      expect(await me()).toEqual(before);
    });

    it('una sesión revocada pierde la carga y la lectura', async () => {
      const own = await issue(OTHER);
      const uploaded = (
        await put(png(5), { token: own.accessToken }).expect(200)
      ).body as { id: string };
      await operator.query(
        `BEGIN; SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL);
         UPDATE criterika.sesiones SET revocada_en=now() WHERE id='${own.sessionId}'; COMMIT;`,
      );
      expectProblem(
        await media(uploaded.id, own.accessToken),
        401,
        'AUTHENTICATION_REQUIRED',
      );
      expectProblem(
        await put(png(6), { token: own.accessToken }),
        401,
        'AUTHENTICATION_REQUIRED',
      );
      await media(uploaded.id, tokens.other).expect(200);
    });

    it('un administrador lee contenido con ADMIN_MANAGE y la evidencia solo con identidad reciente y auditoría', async () => {
      const admin = await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
      const adminMedia = (id: string) => media(id, admin.accessToken);
      const body = png(7);
      const store = async (use: string, owner: string | null) => {
        const id = randomUUID();
        const key = `privacy/media/admin-${id}`;
        storage.objects.set(key, { body, type: 'image/png' });
        await operator.query(
          `INSERT INTO criterika.archivos(id,clave_objeto,uso,tipo_contenido,bytes,ancho,alto,sha256,estado,propietario_cuenta_id)
           VALUES ($1,$2,$3,'image/png',$4,2,1,$5,'ACTIVO',$6)`,
          [
            id,
            key,
            use,
            body.length,
            createHash('sha256').update(body).digest(),
            owner,
          ],
        );
        return id;
      };
      const attachToCase = async (fileId: string) => {
        const caseId = randomUUID();
        await operator.query(
          `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,limite_respuesta_en)
           VALUES ($1,$2,$3,'Ana Prueba','ana.prueba@example.invalid','ACCESO','TODOS_MIS_DATOS','Descripción ficticia',now()+interval '20 days')`,
          [caseId, `F-${caseId.slice(0, 8)}`, PLAYER],
        );
        await operator.query(
          'INSERT INTO criterika.adjuntos_privacidad(solicitud_id,archivo_id) VALUES ($1,$2)',
          [caseId, fileId],
        );
      };
      const accessEvents = async () =>
        (
          await operator.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES' AND recurso_id=$1 AND administrador_id=$2",
            [PLAYER, ADMIN],
          )
        ).rows[0].n;
      const content = await store('CARTA_BASE', null);
      const evidence = await store('EVIDENCIA_PRIVACIDAD', PLAYER);
      const unattached = await store('EVIDENCIA_PRIVACIDAD', PLAYER);
      await attachToCase(evidence);
      const avatar = (await put(png(8)).expect(200)).body as { id: string };

      const read = await adminMedia(content);
      expect(read.status).toBe(200);
      expect(read.headers['content-type']).toBe('image/png');
      expect(read.headers['cache-control']).toBe('no-store');
      expectProblem(await adminMedia(avatar.id), 404, 'RESOURCE_NOT_FOUND');
      expectProblem(await adminMedia(randomUUID()), 404, 'RESOURCE_NOT_FOUND');
      expectProblem(await adminMedia(unattached), 404, 'RESOURCE_NOT_FOUND');
      expect(await accessEvents()).toBe(0);

      await operator.query(
        "UPDATE criterika.sesiones SET identidad_confirmada_en=now()-interval '10 minutes' WHERE id=$1",
        [admin.sessionId],
      );
      expectProblem(
        await adminMedia(evidence),
        403,
        'REAUTHENTICATION_REQUIRED',
      );
      await operator.query(
        'UPDATE criterika.sesiones SET identidad_confirmada_en=now() WHERE id=$1',
        [admin.sessionId],
      );
      expect(await accessEvents()).toBe(0);
      await adminMedia(evidence).expect(200);
      expect(await accessEvents()).toBe(1);

      await operator.query(
        `BEGIN; SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL);
         UPDATE criterika.sesiones SET revocada_en=now() WHERE id='${admin.sessionId}'; COMMIT;`,
      );
      expectProblem(await adminMedia(content), 401, 'AUTHENTICATION_REQUIRED');
    });
  },
);
