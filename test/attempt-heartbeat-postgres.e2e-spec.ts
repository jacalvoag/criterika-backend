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
import { AttemptExpiryService } from '../src/modules/gameplay/attempt-expiry.service.js';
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
    async function acceptLegal() {
      await operator.query(
        readFileSync(
          new URL('../database/fixtures/02_registro.sql', import.meta.url),
          'utf8',
        ).replace(
          /INSERT INTO criterika.cuentas[\s\S]*?FROM generate_series\(1,3\) n;/,
          '',
        ),
      );
      await app
        .get(TransactionRunner)
        .run(
          { tipo: 'JUGADOR', actorId: PLAYER, requestId: randomUUID() },
          async (tx) => {
            const id = randomUUID();
            await tx.query(
              `INSERT INTO criterika.aceptaciones_legales(id,cuenta_id,terminos_version_id,aviso_version_id,acepta_terminos,reconoce_aviso_presentado,aceptada_en,ip)
            VALUES($1,$2,'00000000-0000-4000-8000-000000000101','00000000-0000-4000-8000-000000000102',true,true,now(),'192.0.2.20')`,
              [id, PLAYER],
            );
            await tx.query(
              `INSERT INTO criterika.aceptacion_finalidades(aceptacion_id,aviso_version_id,finalidad_codigo)
            VALUES($1,'00000000-0000-4000-8000-000000000102','cuenta')`,
              [id],
            );
          },
        );
    }
    const start = (level = LEVEL, key = randomUUID()) =>
      request(app.getHttpServer())
        .post(`/api/v1/levels/${level}/attempts`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key)
        .send({ zonaHoraria: 'America/Mexico_City' });
    const get = (path: string, bearer = token) =>
      request(app.getHttpServer())
        .get(`/api/v1/${path}`)
        .set('Authorization', `Bearer ${bearer}`);
    const answer = (
      id: string,
      execution: string,
      body: object,
      key = randomUUID(),
    ) =>
      request(app.getHttpServer())
        .post(`/api/v1/attempts/${id}/executions/${execution}/answers`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key)
        .send(body);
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

    it('inicia, recorre las cinco actividades y entrega la primera recompensa una sola vez', async () => {
      await start().expect(503);
      await acceptLegal();
      const startKey = randomUUID();
      const started = await start(LEVEL, startKey).expect(201);
      const id = started.body.id;
      expect((await start(LEVEL, startKey).expect(201)).body).toEqual(
        started.body,
      );
      expect((await start().expect(409)).body.code).toBe(
        'ACTIVE_ATTEMPT_EXISTS',
      );
      await get(`attempts/${id}/execution`, otherToken).expect(404);

      async function passFirstLevel(attemptId: string) {
        const memory = (
          await get(`attempts/${attemptId}/execution`).expect(200)
        ).body;
        expect(memory.tipo).toBe('MEMORAMA');
        expect(memory.tarjetas).toHaveLength(4);
        expect(JSON.stringify(memory)).not.toMatch(/parejaId|seed/);
        const cardId = (label: string) =>
          memory.tarjetas.find(
            (card: { texto: string }) => card.texto === label,
          ).id;
        const primary = {
          tipo: 'MEMORAMA',
          tarjetasIds: [
            cardId('Respeto'),
            cardId('Considerar derechos ajenos'),
          ],
        };
        const key = randomUUID();
        const first = await answer(attemptId, memory.id, primary, key).expect(
          200,
        );
        expect(first.body.retroalimentacion.correcta).toBe(true);
        const replay = await answer(attemptId, memory.id, primary, key).expect(
          200,
        );
        expect(replay.headers['idempotency-replayed']).toBe('true');
        expect(replay.body).toEqual(first.body);
        await answer(attemptId, memory.id, primary).expect(422);
        await answer(attemptId, memory.id, {
          tipo: 'MEMORAMA',
          tarjetasIds: [cardId('Honestidad'), cardId('Informar con veracidad')],
        }).expect(200);

        const quiz = (await get(`attempts/${attemptId}/execution`).expect(200))
          .body;
        expect(quiz.tipo).toBe('PREGUNTAS');
        expect(JSON.stringify(quiz)).not.toMatch(
          /opcionCorrectaId|explicacion/,
        );
        await answer(attemptId, quiz.id, {
          tipo: 'PREGUNTAS',
          preguntaId: quiz.preguntaActual.id,
          opcionId: quiz.preguntaActual.opciones[0].id,
        }).expect(200);

        const match = (await get(`attempts/${attemptId}/execution`).expect(200))
          .body;
        expect(match.tipo).toBe('RELACIONAR');
        const assoc = (left: string, right: string) => ({
          tipo: 'RELACIONAR',
          izquierdaId: match.izquierda.find(
            (item: { texto: string }) => item.texto === left,
          ).id,
          derechaId: match.derecha.find(
            (item: { texto: string }) => item.texto === right,
          ).id,
        });
        await answer(
          attemptId,
          match.id,
          assoc('Integridad', 'Evitar alteraciones'),
        ).expect(200);
        return (
          await answer(
            attemptId,
            match.id,
            assoc('Disponibilidad', 'Acceso oportuno'),
          ).expect(200)
        ).body;
      }

      const approved = await passFirstLevel(id);
      expect(approved.intento).toMatchObject({
        estado: 'APROBADO',
        vidaReservada: false,
        recompensaOtorgada: { gemas: 150, xp: 100, cartaId: null },
      });
      expect((await get(`attempts/${id}`).expect(200)).body).toEqual(
        approved.intento,
      );
      await get(`attempts/${id}`, otherToken).expect(404);
      const practice = await start().expect(201);
      const repeated = await passFirstLevel(practice.body.id);
      expect(repeated.intento.recompensaOtorgada).toEqual({
        gemas: 0,
        xp: 0,
        cartaId: null,
        terminosIds: [],
      });

      const second = (
        await start('00000000-0000-4000-8000-000000000102').expect(201)
      ).body;
      const word = (await get(`attempts/${second.id}/execution`).expect(200))
        .body;
      expect(word.tipo).toBe('SOPA_LETRAS');
      expect(word.cuadricula[0]).toBe('LEYAB');
      await answer(second.id, word.id, {
        tipo: 'SOPA_LETRAS',
        inicio: { fila: 0, columna: 0 },
        fin: { fila: 0, columna: 2 },
      }).expect(200);
      await answer(second.id, word.id, {
        tipo: 'SOPA_LETRAS',
        inicio: { fila: 1, columna: 0 },
        fin: { fila: 1, columna: 4 },
      }).expect(200);
      const crossword = (
        await get(`attempts/${second.id}/execution`).expect(200)
      ).body;
      expect(crossword.tipo).toBe('CRUCIGRAMA');
      expect(crossword.mascara[0]).toBe('...##');
      expect(JSON.stringify(crossword)).not.toMatch(
        /LEY|ETICA|textoNormalizado/,
      );
      const entries = crossword.pistas.map(
        (clue: { id: string; pista: string }) => ({
          palabraId: clue.id,
          texto: clue.pista === 'Norma jurídica' ? 'LEY' : 'ETICA',
        }),
      );
      await answer(second.id, crossword.id, {
        tipo: 'CRUCIGRAMA',
        respuestas: entries,
      }).expect(200);

      const history = (
        await get('me/attempts?limit=1&estado=APROBADO').expect(200)
      ).body;
      expect(history.items).toHaveLength(1);
      expect(history.nextCursor).toBeTruthy();
      expect(
        (
          await get(
            `me/attempts?limit=1&estado=APROBADO&cursor=${history.nextCursor}`,
          ).expect(200)
        ).body.items[0].id,
      ).toBe(id);
      await get(
        `me/attempts?limit=1&estado=APROBADO&cursor=${history.nextCursor}`,
        otherToken,
      ).expect(400);
    });

    it('liquida una sola vida entre abandono repetido, monitor y heartbeat', async () => {
      const expired = await createAttempt(60_100);
      const before = await snapshot(expired.attempt.id);
      const monitor = app.get(AttemptExpiryService);
      await Promise.all([monitor.sweep(), monitor.sweep()]);
      const terminal = await snapshot(expired.attempt.id);
      expect(terminal).toMatchObject({
        estado: 'ABANDONADO',
        motivo_finalizacion: 'TIMEOUT',
        vidas_totales: before.vidas_totales - 1,
      });
      const abandon = (id: string, key: string) =>
        request(app.getHttpServer())
          .post(`/api/v1/attempts/${id}/abandonments`)
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', key);
      await abandon(expired.attempt.id, randomUUID()).expect(200);
      await post(expired.attempt.id).expect(200);
      expect(await snapshot(expired.attempt.id)).toEqual(terminal);
      const live = await createAttempt(0);
      const key = randomUUID();
      const pair = await Promise.all([
        abandon(live.attempt.id, key).expect(200),
        abandon(live.attempt.id, key).expect(200),
      ]);
      expect(
        pair.map((item) => item.headers['idempotency-replayed']).sort(),
      ).toEqual(['false', 'true']);
      expect(await snapshot(live.attempt.id)).toMatchObject({
        estado: 'ABANDONADO',
        motivo_finalizacion: 'SALIDA_CONFIRMADA',
        vidas_totales: terminal.vidas_totales - 1,
      });
    });

    it('envía un fallo al final de la cola y consume una vida al tercer fallo', async () => {
      await acceptLegal();
      const started = (await start().expect(201)).body;
      const before = await snapshot(started.id);
      const execution = async () =>
        (await get(`attempts/${started.id}/execution`).expect(200)).body;
      const memory = await execution();
      for (let round = 0; round < 2; round++) {
        const left = round === 0 ? 'Respeto' : 'Honestidad';
        const right =
          round === 0 ? 'Considerar derechos ajenos' : 'Informar con veracidad';
        const tarjetasIds = [left, right].map(
          (texto) =>
            memory.tarjetas.find(
              (card: { texto: string }) => card.texto === texto,
            ).id,
        );
        await answer(started.id, memory.id, {
          tipo: 'MEMORAMA',
          tarjetasIds,
        }).expect(200);
      }
      async function failQuiz(expectedNumber: number) {
        const quiz = await execution();
        expect(quiz.numero).toBe(expectedNumber);
        const wrong = quiz.preguntaActual.opciones.find(
          (option: { texto: string }) =>
            option.texto === 'Compartir contraseñas',
        );
        const result = await answer(started.id, quiz.id, {
          tipo: 'PREGUNTAS',
          preguntaId: quiz.preguntaActual.id,
          opcionId: wrong.id,
        }).expect(200);
        expect(result.body.resultadoEjecucion).toBe('FALLIDA');
        return result.body.intento;
      }
      const pending = await failQuiz(1);
      expect(pending.estado).toBe('EN_CURSO');
      expect(pending.actividades[1].estado).toBe('PENDIENTE_RECUPERACION');
      expect(pending.pendientesIds).toEqual([
        pending.actividades[2].actividadId,
        pending.actividades[1].actividadId,
      ]);
      const match = await execution();
      for (const [left, right] of [
        ['Integridad', 'Evitar alteraciones'],
        ['Disponibilidad', 'Acceso oportuno'],
      ]) {
        await answer(started.id, match.id, {
          tipo: 'RELACIONAR',
          izquierdaId: match.izquierda.find(
            (entry: { texto: string }) => entry.texto === left,
          ).id,
          derechaId: match.derecha.find(
            (entry: { texto: string }) => entry.texto === right,
          ).id,
        }).expect(200);
      }
      expect((await failQuiz(2)).estado).toBe('EN_CURSO');
      expect((await snapshot(started.id)).vidas_totales).toBe(
        before.vidas_totales,
      );
      expect(await failQuiz(3)).toMatchObject({
        estado: 'FALLIDO',
        motivoFinalizacion: 'TERCER_FALLO',
        vidaReservada: false,
        recompensaOtorgada: null,
      });
      expect((await snapshot(started.id)).vidas_totales).toBe(
        before.vidas_totales - 1,
      );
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
      expect(response.body.intento.pendientesIds[0]).toBe(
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
