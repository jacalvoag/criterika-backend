import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled =
  process.env['ADMIN_LEGAL_DOCUMENTS_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const doc = (n: number) =>
  '00000000-0000-4000-8000-' + String(n + 0x500).padStart(12, '0');
const UNICODE = '# Título 😀\r\n\r\n  e\u0301 con espacios  \t\n\n';
const BASE_URL = '/api/v1/admin/legal/documents';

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
  'consulta administrativa de documentos legales con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    const get = (path: string, token = adminToken) =>
      request(app.getHttpServer())
        .get(`/api/v1/admin/legal/documents${path}`)
        .set('Authorization', `Bearer ${token}`);
    const snapshot = async () =>
      Promise.all(
        [
          'versiones_documentos_legales',
          'documento_finalidades',
          'aceptaciones_legales',
          'eventos_auditoria',
          'estados_tareas',
        ].map(
          async (t) =>
            (await operator.query(`SELECT * FROM criterika."${t}" ORDER BY 1`))
              .rows,
        ),
      );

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
      operator = new Pool({ connectionString: localOperatorUrl(), max: 2 });
      const { rows: tables } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (tables.length !== 53)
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
         VALUES ($1,'JUGADOR','jugador@example.invalid','jugador@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      await operator.query(`BEGIN;
        SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios de documentos legales.');
        INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion)
          VALUES('${doc(1)}','TERMINOS','borrador-1','Borrador ficticio 1','EDITORIAL',false);
        INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion,sha256,publicada_en,es_vigente,version_recurso)
          VALUES('${doc(2)}','AVISO_PRIVACIDAD','publicado-2',$$${UNICODE}$$,'CONTRACTUAL',true,sha256(convert_to($$${UNICODE}$$,'UTF8')),'2026-03-15T10:00:00Z',false,5);
        INSERT INTO criterika.documento_finalidades(documento_version_id,finalidad_codigo,descripcion_presentada)
          VALUES('${doc(1)}','cuenta','  Descripción  Ñ 😀  ');
        COMMIT;`);
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      const runner = app.get(TransactionRunner);
      const issued = await runner.run(
        { tipo: 'SISTEMA', requestId: randomUUID() },
        (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
      );
      adminToken = issued.accessToken;
      adminSession = issued.sessionId;
      const player = await runner.run(
        { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
        (tx) =>
          app
            .get(RegistrationPlayerSessionsService)
            .issueForNewPlayer(tx, PLAYER, new Date()),
      );
      playerToken = player.accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    const itemsOf = (r: request.Response) =>
      r.body.items.map((i: { id: string }) => i.id) as string[];

    it('lista paginada con cursor, sin caché, sin ETag y sin escrituras', async () => {
      const before = await snapshot();
      const all = await get('').expect(200);
      expect(all.headers['cache-control']).toBe('no-store');
      expect(all.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(all.headers['etag']).toBeUndefined();
      const ids = itemsOf(all);
      expect(ids).toHaveLength(4);
      expect(ids).toEqual([...ids].sort());
      expect(all.body.nextCursor).toBeNull();
      const first = await get('?limit=3').expect(200);
      expect(itemsOf(first)).toEqual(ids.slice(0, 3));
      expect(typeof first.body.nextCursor).toBe('string');
      const second = await get(
        `?limit=3&cursor=${first.body.nextCursor}`,
      ).expect(200);
      expect(itemsOf(second)).toEqual(ids.slice(3));
      expect(second.body.nextCursor).toBeNull();
      for (const value of ['*', '"v1"']) {
        const c = await get('').set('If-None-Match', value);
        expect(c.status).toBe(200);
        expect(itemsOf(c)).toEqual(ids);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('proyección exacta: borrador con nulos, histórico con hash, Markdown Unicode idéntico', async () => {
      const items = (await get('').expect(200)).body.items;
      for (const item of items)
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
      const draft = items.find((i: { id: string }) => i.id === doc(1));
      expect(draft).toMatchObject({
        publicadoEn: null,
        sha256: null,
        versionRecurso: 1,
        finalidades: [
          {
            id: 'cuenta',
            descripcion: '  Descripción  Ñ 😀  ',
            necesaria: true,
          },
        ],
      });
      const historical = items.find((i: { id: string }) => i.id === doc(2));
      expect(historical.contenidoMarkdown).toBe(UNICODE);
      expect(historical.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(historical.versionRecurso).toBe(5);
      expect(JSON.stringify(items)).not.toMatch(/requiereAceptacion|vigente/);
    });

    it('detalle con ETag fuerte y sin 304 ante If-None-Match coincidente o *', async () => {
      const before = await snapshot();
      const ok = await get(`/${doc(2)}`).expect(200);
      expect(ok.headers['etag']).toBe('"v5"');
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(ok.body.id).toBe(doc(2));
      for (const value of ['"v5"', '*', 'W/"v5"']) {
        const c = await get(`/${doc(2)}`).set('If-None-Match', value);
        expect(c.status).toBe(200);
        expect(c.body).toEqual(ok.body);
        expect(c.headers['etag']).toBe('"v5"');
      }
      const missing = await get(`/${randomUUID()}`).expect(404);
      expect(missing.body.code).toBe('RESOURCE_NOT_FOUND');
      await get(`/${doc(2).toUpperCase()}`).expect(200);
      await get('/no-uuid').expect(400);
      await get(`/${doc(2)}?x=1`).expect(400);
      expect(await snapshot()).toEqual(before);
    });

    it('cursor ajeno, alterado o inválido: INVALID_CURSOR', async () => {
      const first = await get('?limit=1').expect(200);
      const cursor: string = first.body.nextCursor;
      for (const q of [
        `?cursor=${cursor}x`,
        '?cursor=abc',
        `?cursor=${cursor.split('.')[0]}.${'A'.repeat(43)}`,
      ]) {
        const r = await get(q).expect(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
        expect(r.headers['content-type']).toMatch(/problem\+json/);
        expect(JSON.stringify(r.body)).not.toContain(cursor);
      }
    });

    it('validación: 422 por límite y 400 por parámetros mal formados', async () => {
      for (const q of ['?limit=0', '?limit=101', '?limit=x'])
        expect((await get(q).expect(422)).body.code).toBe('VALIDATION_FAILED');
      for (const q of ['?otro=1', '?limit=1&limit=2', '?cursor[x]=a'])
        expect((await get(q).expect(400)).body.code).toBe('INVALID_REQUEST');
    });

    it('sin token, cookie, jugador, vencida o basura: 401 con Bearer', async () => {
      const expired = await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app
            .get(AdminSessionsService)
            .issueForAdmin(tx, ADMIN, new Date(Date.now() - 24 * 3600 * 1000)),
        );
      for (const r of [
        await request(app.getHttpServer()).get(BASE_URL),
        await get('', playerToken),
        await get('', 'basura'),
        await get('', expired.accessToken),
        await get(`/${doc(1)}`, playerToken),
        await request(app.getHttpServer())
          .get(BASE_URL)
          .set('Cookie', 'sesion=abc'),
      ]) {
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
      }
    });

    it('sesión revocada y cuenta administrativa deshabilitada: 401 sin documentos', async () => {
      const extra = await app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
          app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
        );
      await get('', extra.accessToken).expect(200);
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [extra.sessionId],
      );
      const revoked = await get('', extra.accessToken).expect(401);
      expect(revoked.body.items).toBeUndefined();
      await operator.query(
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        [ADMIN],
      );
      try {
        const r = await get('').expect(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.body.items).toBeUndefined();
      } finally {
        await operator.query(
          "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
          [ADMIN],
        );
      }
      expect(adminSession).toBeTruthy();
    });
  },
);
