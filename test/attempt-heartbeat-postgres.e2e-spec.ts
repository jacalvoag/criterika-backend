import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';
import { PostgresSessionManagementRepository } from '../src/modules/security/repositories/session-management.repository.js';
import { GameContentRepository } from '../src/modules/content/repositories/game-content.repository.js';
import { GameEconomyRepository } from '../src/modules/economy/repositories/game-economy.repository.js';
import { GameplayRepository } from '../src/modules/gameplay/repositories/gameplay.repository.js';
import { seedTaskStates } from '../database/tests/helpers/task-states.fixture.js';

const enabled = process.env['ATTEMPT_HEARTBEAT_HTTP_TEST'] === '1';
const PLAYER = '00000000-0000-4000-8000-000000000010';
const OTHER = '00000000-0000-4000-8000-000000000011';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const LEVEL = '00000000-0000-4000-8000-000000000101';
const content = new GameContentRepository();
const economy = new GameEconomyRepository();
const attempts = new GameplayRepository();
const sessions = new PostgresSessionManagementRepository();

describe.skipIf(!enabled)(
  'heartbeat HTTP con PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let token: string;
    let otherToken: string;
    let sessionId: string;
    const issue = (id: string) =>
      app
        .get(TransactionRunner)
        .run({ tipo: 'JUGADOR', actorId: id, requestId: randomUUID() }, (tx) =>
          app
            .get(RegistrationPlayerSessionsService)
            .issueForNewPlayer(tx, id, new Date()),
        );
    const post = (attemptId: string, bearer = token) =>
      request(app.getHttpServer())
        .post(`/api/v1/attempts/${attemptId}/heartbeats`)
        .set('Authorization', `Bearer ${bearer}`);
    async function createAttempt(agoMs: number) {
      return app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
          async (tx) => {
            await sessions.lockOwned(tx, PLAYER, [sessionId]);
            await economy.lockPlayerState(tx, PLAYER);
            const level = await content.lockLevelForStart(tx, LEVEL);
            if (!level) throw new Error('Nivel ficticio ausente.');
            const activities = await content.findPublishedActivities(
              tx,
              level.revisionId,
            );
            return attempts.insertAttempt(tx, {
              jugadorId: PLAYER,
              nivelId: LEVEL,
              revisionId: level.revisionId,
              zonaHoraria: 'UTC',
              iniciadoEn: new Date(Date.now() - agoMs),
              gemasPrevistas: 150,
              xpPrevista: 100,
              cartaPrevistaId: null,
              actividades: activities.map((a) => ({
                actividadId: a.actividadId,
                posicionInicial: a.posicion,
              })),
              terminosIds: level.terminosIds,
              primeraEjecucion: { estadoJuego: {} },
            });
          },
        );
    }
    async function snapshot(id: string) {
      const { rows } = await operator.query(
        `SELECT i.estado,i.motivo_finalizacion,i.ultima_comunicacion_en,
      i.finalizado_en,e.vidas_totales,e.proxima_regeneracion_en,
      (SELECT estado FROM criterika.ejecuciones_actividad WHERE intento_id=i.id ORDER BY iniciada_en DESC LIMIT 1) AS ejecucion
      FROM criterika.intentos_nivel i JOIN criterika.estados_jugador e ON e.cuenta_id=i.jugador_id WHERE i.id=$1`,
        [id],
      );
      return rows[0];
    }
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
      operator = new Pool({ connectionString: url.toString(), max: 3 });
      vi.stubEnv('PRIVACY_RESPONSIBLE_NAME', 'Responsable ficticio');
      vi.stubEnv('PRIVACY_CONTACT_EMAIL', 'ficticio@example.invalid');
      vi.stubEnv('PRIVACY_POSTAL_ADDRESS', 'Domicilio ficticio');
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
    });
    beforeEach(async () => {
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
      const issued = await issue(PLAYER);
      token = issued.accessToken;
      sessionId = issued.sessionId;
      otherToken = (await issue(OTHER)).accessToken;
    });
    afterAll(async () => {
      await app?.close();
      await operator?.end();
      vi.unstubAllEnvs();
    });

    it('consulta el intento propio vigente sin alterar el estado ni exponer soluciones', async () => {
      const created = await createAttempt(5_000);
      const before = await snapshot(created.attempt.id);
      const response = await request(app.getHttpServer())
        .get('/api/v1/me/attempts/current')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(response.body.intento).toMatchObject({
        id: created.attempt.id,
        estado: 'EN_CURSO',
        ejecucionActualId: created.ejecucion.id,
        vidaReservada: true,
      });
      const currentActivity = response.body.intento.actividades.find(
        (activity: { estado: string }) => activity.estado === 'EN_EJECUCION',
      );
      expect(response.body.intento.pendientesIds).not.toContain(
        currentActivity.actividadId,
      );
      expect(JSON.stringify(response.body)).not.toMatch(
        /contenido|solucion|respuestaCorrecta/,
      );
      expect(await snapshot(created.attempt.id)).toEqual(before);
      const other = await request(app.getHttpServer())
        .get('/api/v1/me/attempts/current')
        .set('Authorization', `Bearer ${otherToken}`)
        .expect(200);
      expect(other.body).toEqual({ intento: null });
    });
    it('no ofrece el intento vencido ni modifica su reserva al consultar', async () => {
      const created = await createAttempt(60_100);
      const before = await snapshot(created.attempt.id);
      const response = await request(app.getHttpServer())
        .get('/api/v1/me/attempts/current')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(response.body).toEqual({ intento: null });
      expect(await snapshot(created.attempt.id)).toEqual(before);
    });

    it('renueva un intento vigente sin consumir vidas', async () => {
      const created = await createAttempt(5_000);
      const before = await snapshot(created.attempt.id);
      const r = await post(created.attempt.id).expect(200);
      expect(r.body.estado).toBe('EN_CURSO');
      const after = await snapshot(created.attempt.id);
      expect(after.vidas_totales).toBe(before.vidas_totales);
      expect(after.ultima_comunicacion_en.getTime()).toBeGreaterThan(
        before.ultima_comunicacion_en.getTime(),
      );
      expect(after.ejecucion).toBe('EN_CURSO');
    });
    it('dos señales después de 60 segundos cierran una vez y permiten recuperar el estado', async () => {
      const created = await createAttempt(60_100);
      const before = await snapshot(created.attempt.id);
      const responses = await Promise.all([
        post(created.attempt.id),
        post(created.attempt.id),
      ]);
      expect(responses.map((r) => r.status)).toEqual([200, 200]);
      expect(responses.map((r) => r.body.estado)).toEqual([
        'ABANDONADO',
        'ABANDONADO',
      ]);
      const after = await snapshot(created.attempt.id);
      expect(after.vidas_totales).toBe(before.vidas_totales - 1);
      expect(after.motivo_finalizacion).toBe('TIMEOUT');
      expect(after.ejecucion).toBe('FALLIDA');
      expect((await post(created.attempt.id).expect(200)).body.estado).toBe(
        'ABANDONADO',
      );
      expect(await snapshot(created.attempt.id)).toEqual(after);
    });
    it('rechaza sesión inválida, intento ajeno e inexistente', async () => {
      const created = await createAttempt(0);
      await post(created.attempt.id, 'invalido').expect(401);
      await post(created.attempt.id, otherToken).expect(404);
      await post(randomUUID()).expect(404);
      await operator.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [sessionId],
      );
      await post(created.attempt.id).expect(401);
    });
    it('permite recuperar un intento terminal sancionado, pero no procesar uno activo', async () => {
      const created = await createAttempt(60_100);
      await post(created.attempt.id).expect(200);
      const after = await snapshot(created.attempt.id);
      await app
        .get(TransactionRunner)
        .run(
          { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
          (tx) =>
            tx.query(
              `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
       VALUES($1,$2,'TEMPORAL','Motivo ficticio',$3,now()-interval '1 minute',now()+interval '1 day')`,
              [randomUUID(), PLAYER, ADMIN],
            ),
        );
      expect((await post(created.attempt.id).expect(200)).body.estado).toBe(
        'ABANDONADO',
      );
      expect(await snapshot(created.attempt.id)).toEqual(after);
      const active = await createAttempt(0);
      const beforeActive = await snapshot(active.attempt.id);
      expect((await post(active.attempt.id).expect(403)).body.code).toBe(
        'ACCOUNT_RESTRICTED',
      );
      expect(await snapshot(active.attempt.id)).toEqual(beforeActive);
    });
    it('revierte intento, ejecución y vidas si falla la actualización del estado', async () => {
      const created = await createAttempt(60_100);
      const before = await snapshot(created.attempt.id);
      await operator.query(`CREATE FUNCTION criterika.test_fallo_vida_codex() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fallo ficticio'; END $$`);
      await operator.query(`CREATE TRIGGER test_fallo_vida_codex BEFORE UPDATE OF vidas_totales ON criterika.estados_jugador
      FOR EACH ROW EXECUTE FUNCTION criterika.test_fallo_vida_codex()`);
      try {
        await post(created.attempt.id).expect(500);
        expect(await snapshot(created.attempt.id)).toEqual(before);
      } finally {
        await operator.query(
          'DROP TRIGGER test_fallo_vida_codex ON criterika.estados_jugador',
        );
        await operator.query('DROP FUNCTION criterika.test_fallo_vida_codex()');
      }
    });
  },
);
