import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const enabled = process.env['LEVEL_PREVIEW_HTTP_TEST'] === '1';
const PLAYER = '00000000-0000-4000-8000-000000000010';
const LEVEL = '00000000-0000-4000-8000-000000000101';
const TERMS = '00000000-0000-4000-8000-000000000101';
const PRIVACY = '00000000-0000-4000-8000-000000000102';
const ACTIVITY = '00000000-0000-4000-8000-000000001001';
const REVISION = '00000000-0000-4000-8000-000000000200';

describe.skipIf(!enabled)(
  'vista previa HTTP con PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let token: string;
    const get = (level = LEVEL, bearer = token) =>
      request(app.getHttpServer())
        .get(`/api/v1/levels/${level}`)
        .set('Authorization', `Bearer ${bearer}`);
    const run = (work: (tx: PoolClient) => Promise<unknown>) =>
      app
        .get(TransactionRunner)
        .run({ tipo: 'SISTEMA', requestId: randomUUID() }, work);
    const issue = () =>
      app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
          (tx) =>
            app
              .get(RegistrationPlayerSessionsService)
              .issueForNewPlayer(tx, PLAYER, new Date()),
        );

    beforeAll(async () => {
      const url = new URL(process.env['PERSISTENCE_TEST_ADMIN_URL'] ?? '');
      if (
        process.env['NODE_ENV'] !== 'test' ||
        !['127.0.0.1', 'localhost', '::1'].includes(
          process.env['DB_HOST'] ?? '',
        ) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !['postgres:', 'postgresql:'].includes(url.protocol) ||
        Number(url.port || '5432') !==
          Number(process.env['DB_PORT'] || '5432') ||
        !/^criterika_prueba_[a-z0-9_]+$/.test(process.env['DB_NAME'] ?? '') ||
        url.pathname !== `/${process.env['DB_NAME']}` ||
        decodeURIComponent(url.username) === process.env['DB_USER']
      )
        throw new Error(
          'Solo se admite una base local desechable con logins separados.',
        );
      vi.stubEnv('PRIVACY_RESPONSIBLE_NAME', 'Responsable ficticio');
      vi.stubEnv('PRIVACY_CONTACT_EMAIL', 'ficticio@example.invalid');
      vi.stubEnv('PRIVACY_POSTAL_ADDRESS', 'Domicilio ficticio');
      operator = new Pool({ connectionString: url.toString(), max: 2 });
      const { rows } = await operator.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      );
      if (rows.length !== 54)
        throw new Error('Preparar la base desechable con migraciones.');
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
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      token = (await issue()).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    it('devuelve 503 cuando no existen documentos legales vigentes', async () => {
      const r = await get().expect(503);
      expect(r.body.code).toBe('LEGAL_CONFIGURATION_MISSING');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.requestId).toBe(r.headers['x-request-id']);
    });
    it('distingue aceptación pendiente, respuesta aceptada y texto Unicode sin escribir datos', async () => {
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ).replace(
          /INSERT INTO criterika.cuentas[\s\S]*?FROM generate_series\(1,3\) n;/,
          '',
        ),
      );
      const pending = await get().expect(200);
      expect(pending.body.motivosBloqueo).toContain('ACEPTACION_REQUERIDA');
      const id = randomUUID();
      await run(async (tx) => {
        await tx.query(
          `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
        VALUES($1,$2,$3,$4,true,true,now(),'192.0.2.20')`,
          [id, PLAYER, TERMS, PRIVACY],
        );
        await tx.query(
          'INSERT INTO criterika.aceptacion_finalidades(aceptacion_id,aviso_version_id,finalidad_codigo) VALUES($1,$2,$3)',
          [id, PRIVACY, 'cuenta'],
        );
      });
      const text = '😀'.repeat(2000);
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL session_replication_role=replica');
        await client.query(
          'UPDATE criterika.actividades_revision SET instrucciones=$1 WHERE revision_id=$2 AND actividad_id=$3',
          [text, REVISION, ACTIVITY],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      const before = await operator.query(
        'SELECT * FROM criterika.estados_jugador WHERE cuenta_id=$1',
        [PLAYER],
      );
      const beforeAttempts = await operator.query(
        'SELECT count(*)::int AS count FROM criterika.intentos_nivel',
      );
      const result = await get().expect(200);
      expect(result.body.actividades[0].instrucciones).toBe(text);
      expect(result.body.motivosBloqueo).not.toContain('ACEPTACION_REQUERIDA');
      expect(JSON.stringify(result.body)).not.toMatch(
        /opcionCorrectaId|contenido|parejas/,
      );
      expect(
        (
          await operator.query(
            'SELECT * FROM criterika.estados_jugador WHERE cuenta_id=$1',
            [PLAYER],
          )
        ).rows,
      ).toEqual(before.rows);
      expect(
        (
          await operator.query(
            'SELECT count(*)::int AS count FROM criterika.intentos_nivel',
          )
        ).rows,
      ).toEqual(beforeAttempts.rows);
    });
    it('rechaza credenciales inválidas y niveles no visibles', async () => {
      await get(LEVEL, 'invalido').expect(401);
      await get('00000000-0000-4000-8000-000000000131').expect(404);
      const issued = await issue();
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [issued.sessionId],
      );
      await get(LEVEL, issued.accessToken).expect(401);
    });
    it('rechaza una cuenta en cancelación con sesión previa', async () => {
      const issued = await issue();
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Prueba ficticia')",
        );
        await client.query(
          "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
          [PLAYER],
        );
        await client.query('COMMIT');
        await get(LEVEL, issued.accessToken).expect(401);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    });
  },
);
