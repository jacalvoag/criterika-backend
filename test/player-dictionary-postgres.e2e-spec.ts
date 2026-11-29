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
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const integrationEnabled = process.env['PLAYER_DICTIONARY_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const term = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const BASE = '/api/v1/dictionary/terms';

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
  'diccionario del jugador con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let token: string;
    let otherToken: string;
    let adminToken: string;
    const get = (path = '', bearer = token) =>
      request(app.getHttpServer())
        .get(`${BASE}${path}`)
        .set('Authorization', `Bearer ${bearer}`);
    const newPlayerSession = (id: string) =>
      app
        .get(TransactionRunner)
        .run({ tipo: 'JUGADOR', actorId: id, requestId: randomUUID() }, (tx) =>
          app
            .get(RegistrationPlayerSessionsService)
            .issueForNewPlayer(tx, id, new Date()),
        );
    const snapshot = async () =>
      Promise.all(
        [
          'terminos_desbloqueados',
          'estados_jugador',
          'aceptaciones_legales',
          'eventos_auditoria',
          'terminos',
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
      if (tables.length !== 54)
        throw new Error('Preparar la base desechable con migración 0001.');
      await operator.query(
        'TRUNCATE ' +
          tables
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
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ).replace(
          /INSERT INTO criterika.cuentas[\s\S]*?FROM generate_series\(1,3\) n;/,
          '',
        ),
      );
      await operator.query(`BEGIN;
        SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios de consulta de diccionario.');
        UPDATE criterika.terminos SET nombre_publicado=CASE WHEN id='${term(4001)}' THEN 'Alfa' ELSE 'Beta' END;
        INSERT INTO criterika.terminos(id,nombre_borrador,categoria_borrador,definicion_borrador,ejemplo_borrador,nombre_publicado,categoria_publicada,definicion_publicada,ejemplo_publicado,estado)
        VALUES ('${term(5001)}','Borrador privado','Privada','Definición privada','Ejemplo privado','Beta','Ética','Definición de Beta','Ejemplo de Beta','PUBLICADO'),
          ('${term(5002)}','Borrador privado','Privada','Definición privada','Ejemplo privado','Porcentaje % y guion _','Operación','Definición publicada','Ejemplo publicado','PUBLICADO'),
          ('${term(5004)}','Término secreto','Privada','Definición secreta','Ejemplo secreto',NULL,NULL,NULL,NULL,'BORRADOR');
        INSERT INTO criterika.terminos_desbloqueados(jugador_id,termino_id,aprobacion_origen_id)
          SELECT '${PLAYER}',id,'00000000-0000-4000-8000-000000008001'
          FROM criterika.terminos WHERE estado='PUBLICADO';
        COMMIT;`);
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      token = (await newPlayerSession(PLAYER)).accessToken;
      otherToken = (await newPlayerSession(OTHER)).accessToken;
      adminToken = (
        await app
          .get(TransactionRunner)
          .run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
            app.get(AdminSessionsService).issueForAdmin(tx, ADMIN, new Date()),
          )
      ).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    it('lista paginada con cursor, filtros y encabezados, sin escrituras', async () => {
      const before = await snapshot();
      const first = await get('?limit=2').expect(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.headers['etag']).toBeUndefined();
      expect(first.body.items.map((i: { id: string }) => i.id)).toEqual([
        term(4001),
        term(4002),
      ]);
      expect(typeof first.body.nextCursor).toBe('string');
      expect(first.body.items[0]).toEqual({
        id: term(4001),
        nombre: 'Alfa',
        categoria: expect.any(String),
        definicion: expect.any(String),
        ejemplo: expect.any(String),
        fuenteUrl: null,
      });
      const second = await get(
        `?limit=5&cursor=${first.body.nextCursor}`,
      ).expect(200);
      expect(second.body.items.map((i: { id: string }) => i.id)).toEqual([
        term(5001),
        term(5002),
      ]);
      expect(second.body.nextCursor).toBeNull();
      expect(
        (await get('?q=%25').expect(200)).body.items.map(
          (i: { id: string }) => i.id,
        ),
      ).toEqual([term(5002)]);
      const conditional = await get().set('If-None-Match', '*');
      expect(conditional.status).toBe(200);
      expect(await snapshot()).toEqual(before);
    });

    it('detalle propio; ajeno, borrador e inexistente dan el mismo 404', async () => {
      const ok = await get(`/${term(5001)}`).expect(200);
      expect(ok.body).toMatchObject({ id: term(5001), nombre: 'Beta' });
      const bodies = [
        await get(`/${term(5001)}`, otherToken).expect(404),
        await get(`/${term(5004)}`).expect(404),
        await get(`/${randomUUID()}`).expect(404),
      ];
      for (const r of bodies) expect(r.body.code).toBe('RESOURCE_NOT_FOUND');
      await get('/no-uuid').expect(400);
      expect((await get('', otherToken).expect(200)).body).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('cursor de otra cuenta, otros filtros o alterado: INVALID_CURSOR', async () => {
      const first = await get('?q=beta&limit=1').expect(200);
      const cursor: string = first.body.nextCursor;
      for (const [path, bearer] of [
        [`?q=beta&cursor=${cursor}`, otherToken],
        [`?q=alfa&cursor=${cursor}`, token],
        [`?q=beta&cursor=${cursor}x`, token],
        ['?cursor=abc', token],
      ] as const) {
        const r = await get(path, bearer).expect(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
        expect(JSON.stringify(r.body)).not.toContain(cursor);
      }
    });

    it('validación: 422 por valores y 400 por parámetros mal formados', async () => {
      for (const q of ['?limit=0', '?q=', '?categoria=' + 'a'.repeat(121)])
        expect((await get(q).expect(422)).body.code).toBe('VALIDATION_FAILED');
      for (const q of ['?otro=1', '?playerId=x', '?q=a&q=b'])
        expect((await get(q).expect(400)).body.code).toBe('INVALID_REQUEST');
    });

    it('sin token, cookie, token administrativo o basura: 401 con Bearer', async () => {
      for (const r of [
        await request(app.getHttpServer()).get(BASE),
        await get('', adminToken),
        await get('', 'basura'),
        await request(app.getHttpServer())
          .get(BASE)
          .set('Cookie', 'sesion=abc'),
      ]) {
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(r.headers['cache-control']).toBe('no-store');
      }
    });

    it('sesión revocada y cuenta inhabilitada: 401', async () => {
      const extra = await newPlayerSession(PLAYER);
      await get('', extra.accessToken).expect(200);
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE cuenta_id=$1 AND revocada_en IS NULL AND id IN (SELECT id FROM criterika.sesiones WHERE cuenta_id=$1 ORDER BY creada_en DESC LIMIT 1)',
        [PLAYER],
      );
      await get('', extra.accessToken).expect(401);
      await operator.query(
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        [PLAYER],
      );
      try {
        const r = await get().expect(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
      } finally {
        await operator.query(
          "UPDATE criterika.cuentas SET situacion_operativa='HABILITADA' WHERE id=$1",
          [PLAYER],
        );
      }
    });
  },
);
