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

const integrationEnabled =
  process.env['PLAYER_LEARNING_PATH_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-000000000011';
const OTHER = '00000000-0000-4000-8000-000000000010';
const n = (v: number) =>
  '00000000-0000-4000-8000-' + v.toString(16).padStart(12, '0');
const BASE_URL = '/api/v1/learning/path';
const UNIT = { a: n(0x100), b: n(0x110), c: n(0x120), f: n(0x150) };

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
  'camino de aprendizaje del jugador con la aplicación real y PostgreSQL local desechable',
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
          'intentos_nivel',
          'aprobaciones_nivel',
          'compras_vidas',
          'estados_jugador',
          'movimientos_gemas',
          'sesiones',
          'aceptaciones_legales',
          'eventos_auditoria',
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
      const approve = (who: string, level: number, revision: number) => {
        const attempt = randomUUID();
        return `INSERT INTO criterika.intentos_nivel(id,jugador_id,nivel_id,revision_id,estado,motivo_finalizacion,iniciado_en,ultima_comunicacion_en,finalizado_en,zona_horaria,gemas_previstas,xp_prevista)
          VALUES('${attempt}','${who}','${n(level)}','${n(revision)}','APROBADO','TODAS_SUPERADAS',now()-interval '2 days',now()-interval '2 days',now()-interval '2 days','America/Mexico_City',150,100);
        INSERT INTO criterika.aprobaciones_nivel(id,jugador_id,nivel_id,intento_origen_id,aprobada_en,gemas_otorgadas,xp_otorgada)
          VALUES(gen_random_uuid(),'${who}','${n(level)}','${attempt}',now()-interval '2 days',150,100);`;
      };
      await operator.query(`BEGIN;
        SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios del camino de aprendizaje.');
        SET LOCAL session_replication_role=replica;
        INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES
          ('${n(0x140)}','Sin niveles visibles','F',5,'PUBLICADO'),('${UNIT.f}','Unidad final','F',6,'PUBLICADO');
        INSERT INTO criterika.niveles(id,unidad_id,orden,tipo,nombre_borrador,estado,revision_publicada_id) VALUES
          ('${n(0x141)}','${n(0x140)}',1,'NORMAL','Borrador secreto','BORRADOR',NULL),
          ('${n(0x151)}','${UNIT.f}',1,'NORMAL','Borrador secreto','PUBLICADO','${n(0x1151)}'),
          ('${n(0x153)}','${UNIT.f}',2,'NORMAL','Borrador secreto','BORRADOR',NULL);
        INSERT INTO criterika.revisiones_nivel(id,nivel_id,numero,nombre_publicado) VALUES('${n(0x1151)}','${n(0x151)}',1,'Nivel final publicado');
        ${approve(OTHER, 0x101, 0x200)} ${approve(OTHER, 0x102, 0x201)} ${approve(OTHER, 0x103, 0x202)}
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

    it('lista paginada por unidades, sin caché, sin ETag y sin escrituras', async () => {
      const before = await snapshot();
      const first = await get('?limit=1').expect(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.headers['etag']).toBeUndefined();
      expect(Object.keys(first.body).sort()).toEqual(['items', 'nextCursor']);
      expect(first.body.items.map((u: { id: string }) => u.id)).toEqual([
        UNIT.a,
      ]);
      expect(first.body.items[0].niveles).toHaveLength(3);
      const second = await get(
        `?limit=1&cursor=${first.body.nextCursor}`,
      ).expect(200);
      expect(second.body.items.map((u: { id: string }) => u.id)).toEqual([
        UNIT.b,
      ]);
      expect(second.body.items[0].niveles[0]).toMatchObject({
        disponible: false,
        motivoNoDisponible: 'PRERREQUISITO',
      });
      const all = await get().expect(200);
      expect(all.body.items.map((u: { id: string }) => u.id)).toEqual([
        UNIT.a,
        UNIT.b,
        UNIT.c,
        UNIT.f,
      ]);
      expect(all.body.nextCursor).toBeNull();
      expect((await get().set('If-None-Match', '*')).status).toBe(200);
      expect(await snapshot()).toEqual(before);
    });

    it('progreso propio de cada jugador y sin contenido privado', async () => {
      const mine = (await get().expect(200)).body.items;
      const theirs = (await get('', otherToken).expect(200)).body.items;
      expect(mine[0]).toMatchObject({
        completada: false,
        nivelesCompletados: 1,
      });
      expect(theirs[0]).toMatchObject({
        completada: true,
        nivelesCompletados: 3,
      });
      expect(mine[0].niveles[2].motivoNoDisponible).toBe('PRERREQUISITO');
      expect(theirs[0].niveles[2].motivoNoDisponible).toBeNull();
      const text = JSON.stringify([mine, theirs]);
      expect(text).not.toMatch(/ecreto|borrador|Borrador/);
      expect(text).not.toMatch(/instrucciones|criterio|contenido/);
      expect(text).not.toContain(OTHER);
      expect(text).not.toContain(PLAYER);
    });

    it('un texto válido con caracteres suplementarios no produce 500', async () => {
      const emoji = '😀'.repeat(120);
      await operator.query(`BEGIN;
        SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios del camino de aprendizaje.');
        UPDATE criterika.unidades SET nombre='${emoji}',descripcion='${'😀'.repeat(2000)}' WHERE id='${UNIT.a}';
        COMMIT;`);
      try {
        const r = await get('?limit=1').expect(200);
        expect(r.body.items[0].nombre).toBe(emoji);
        expect(r.body.items[0].descripcion).toBe('😀'.repeat(2000));
      } finally {
        await operator.query(`BEGIN;
          SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios del camino de aprendizaje.');
          UPDATE criterika.unidades SET nombre='Unidad ficticia 1',descripcion='Fixture educativo de persistencia' WHERE id='${UNIT.a}';
          COMMIT;`);
      }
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
      for (const q of [
        '?otro=1',
        '?playerId=x',
        '?limit=1&limit=2',
        '?limit[a]=1',
      ])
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
