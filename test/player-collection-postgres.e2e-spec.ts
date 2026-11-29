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

const integrationEnabled = process.env['PLAYER_COLLECTION_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const card = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const BASE_URL = '/api/v1/collection/cards';
const BASE = '00000000-0000-4000-8000-000000005000';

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
  'colección del jugador con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let token: string;
    let otherToken: string;
    let adminToken: string;
    const get = (path = '', bearer = token) =>
      request(app.getHttpServer())
        .get(`${BASE_URL}${path}`)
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
          'cartas_obtenidas',
          'evoluciones_obtenidas',
          'estados_jugador',
          'aceptaciones_legales',
          'eventos_auditoria',
          'cartas',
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
        SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios de colección.');
        SET LOCAL session_replication_role=replica;
        INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES
          ('00000000-0000-4000-8000-000000000230','U3','F',103,'PUBLICADO'),('00000000-0000-4000-8000-000000000240','U4','F',104,'PUBLICADO');
        INSERT INTO criterika.cartas(id,unidad_id,nombre_borrador,descripcion_borrador,nombre_publicado,descripcion_publicada,imagen_base_publicada_id,estado) VALUES
          ('${card(6003)}','00000000-0000-4000-8000-000000000230','Borrador secreto','x','Carta 3','Descripción 3','${BASE}','PUBLICADO'),
          ('${card(6004)}','00000000-0000-4000-8000-000000000240','Borrador secreto','x','Carta 4','Descripción 4','${BASE}','PUBLICADO');
        INSERT INTO criterika.etapas_carta(carta_id,numero,imagen_publicada_id)
          SELECT c,n,('00000000-0000-4000-8000-00000000500'||n)::uuid FROM unnest(ARRAY['${card(6003)}','${card(6004)}']::uuid[]) c, generate_series(1,3) n;
        INSERT INTO criterika.cartas_obtenidas(jugador_id,carta_id,aprobacion_origen_id) VALUES
          ('${PLAYER}','${card(6003)}',gen_random_uuid()),('${OTHER}','${card(6004)}',gen_random_uuid());
        INSERT INTO criterika.evoluciones_obtenidas(jugador_id,carta_obtenida_id,carta_id,numero_etapa,gemas_gastadas)
          SELECT jugador_id,id,carta_id,1,150 FROM criterika.cartas_obtenidas;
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

    it('lista paginada con cursor, sin caché, sin ETag y sin escrituras', async () => {
      const before = await snapshot();
      const first = await get('?limit=2').expect(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.headers['etag']).toBeUndefined();
      const ids = first.body.items.map((i: { id: string }) => i.id);
      expect(ids).toEqual([card(6000), card(6003)]);
      expect(typeof first.body.nextCursor).toBe('string');
      const second = await get(
        `?limit=5&cursor=${first.body.nextCursor}`,
      ).expect(200);
      expect(second.body.items.map((i: { id: string }) => i.id)).toEqual([
        card(6004),
      ]);
      expect(second.body.nextCursor).toBeNull();
      const conditional = await get().set('If-None-Match', '*');
      expect(conditional.status).toBe(200);
      expect(await snapshot()).toEqual(before);
    });

    it('catálogo no adquirido con imágenes ocultas y adquisiciones de cada jugador sin mezclar', async () => {
      const mine = (await get('').expect(200)).body.items;
      const unowned = mine.find((i: { id: string }) => i.id === card(6000));
      expect(unowned).toMatchObject({
        obtenida: false,
        imagenBaseMediaId: null,
        etapaActual: 0,
      });
      const owned = mine.find((i: { id: string }) => i.id === card(6003));
      expect(owned).toMatchObject({
        obtenida: true,
        imagenBaseMediaId: BASE,
        etapaActual: 1,
      });
      expect(
        owned.evoluciones.map(
          (e: { imagenMediaId: string | null }) => e.imagenMediaId,
        ),
      ).toEqual(['00000000-0000-4000-8000-000000005001', null, null]);
      const theirs = (await get('', otherToken).expect(200)).body.items;
      const sameCard = (items: { id: string }[]) =>
        items.find((i) => i.id === card(6004));
      expect(sameCard(mine as never[])).toMatchObject({
        obtenida: false,
        imagenBaseMediaId: null,
      });
      expect(sameCard(theirs)).toMatchObject({
        obtenida: true,
        imagenBaseMediaId: BASE,
      });
      expect(
        theirs.find((i: { id: string }) => i.id === card(6003)),
      ).toMatchObject({ obtenida: false, imagenBaseMediaId: null });
    });

    it('detalle: propio, no adquirido publicado, borrador e inexistente', async () => {
      expect((await get(`/${card(6003)}`).expect(200)).body).toMatchObject({
        id: card(6003),
        obtenida: true,
      });
      expect(
        (await get(`/${card(6000)}`).expect(200)).body.imagenBaseMediaId,
      ).toBeNull();
      for (const id of [card(6001), randomUUID()]) {
        const r = await get(`/${id}`).expect(404);
        expect(r.body.code).toBe('RESOURCE_NOT_FOUND');
      }
      await get(`/${card(6003).toUpperCase()}`).expect(200);
      await get('/no-uuid').expect(400);
    });

    it('cursor de otra cuenta, alterado o inválido: INVALID_CURSOR', async () => {
      const first = await get('?limit=1').expect(200);
      const cursor: string = first.body.nextCursor;
      for (const [path, bearer] of [
        [`?cursor=${cursor}`, otherToken],
        [`?cursor=${cursor}x`, token],
        ['?cursor=abc', token],
      ] as const) {
        const r = await get(path, bearer).expect(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
        expect(JSON.stringify(r.body)).not.toContain(cursor);
      }
    });

    it('validación: 422 por límite y 400 por parámetros mal formados', async () => {
      for (const q of ['?limit=0', '?limit=101', '?limit=x'])
        expect((await get(q).expect(422)).body.code).toBe('VALIDATION_FAILED');
      for (const q of ['?otro=1', '?playerId=x', '?limit=1&limit=2', '?q=a'])
        expect((await get(q).expect(400)).body.code).toBe('INVALID_REQUEST');
    });

    it('sin token, cookie, token administrativo o basura: 401 con Bearer', async () => {
      for (const r of [
        await request(app.getHttpServer()).get(BASE_URL),
        await get('', adminToken),
        await get('', 'basura'),
        await request(app.getHttpServer())
          .get(BASE_URL)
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
