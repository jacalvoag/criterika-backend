import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { configureBodyParsing } from '../src/modules/legal/admin-legal-draft-body-parser.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { AdminLegalPublicationService } from '../src/modules/legal/admin-legal-publication.service.js';
import { PostgresLegalPublicationRepository } from '../src/modules/legal/repositories/legal-publication.repository.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_LEGAL_PUBLISH_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const BASE_URL = '/api/v1/admin/legal/documents';
const TEXT = `# Documento ficticio de pruebas\n\n${'texto '.repeat(30)}`;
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
  'publicación legal administrativa con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let adminSession: string;
    let playerToken: string;
    let labels = 0;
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
      operator = new Pool({ connectionString: localOperatorUrl(), max: 4 });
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
      // The address limiter is process-local and counts every request, valid or
      // not; the other cases use a permissive one and the limit has its own app.
      const module = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(REGISTRATION_RATE_LIMITER)
        .useValue({ check: async () => ({ allowed: true as const }) })
        .compile();
      app = module.createNestApplication();
      configureBodyParsing(app);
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

    const one = async (sql: string, params: unknown[] = []) =>
      (await operator.query(sql, params)).rows[0] as Record<string, any>;
    const count = async (sql: string) => (await one(sql)).n as number;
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
      seed(`DELETE FROM criterika.aceptacion_finalidades; DELETE FROM criterika.aceptaciones_legales;
        DELETE FROM criterika.documento_finalidades; DELETE FROM criterika.versiones_documentos_legales;
        DELETE FROM criterika.finalidades WHERE codigo<>'cuenta';
        DELETE FROM criterika.controles_idempotencia; DELETE FROM criterika.auditoria_sujetos; DELETE FROM criterika.eventos_auditoria;
        INSERT INTO criterika.versiones_documentos_legales(id,tipo,etiqueta_version,contenido_markdown,tipo_cambio,requiere_aceptacion)
         VALUES ('00000000-0000-4000-8000-000000000101','TERMINOS','prueba-1','Términos ficticios de pruebas.','CONTRACTUAL',true),
                ('00000000-0000-4000-8000-000000000102','AVISO_PRIVACIDAD','prueba-1','Aviso ficticio de pruebas.','CONTRACTUAL',true);
        INSERT INTO criterika.documento_finalidades(documento_version_id,finalidad_codigo,descripcion_presentada)
         VALUES ('00000000-0000-4000-8000-000000000102','cuenta','Finalidad ficticia presentada.');
        UPDATE criterika.versiones_documentos_legales SET sha256=sha256(convert_to(contenido_markdown,'UTF8')),
         publicada_en='2026-11-23T00:00:00Z',es_vigente=true`);
    const confirmIdentity = (at = 'now()') =>
      operator.query(
        `UPDATE criterika.sesiones SET identidad_confirmada_en=${at} WHERE id=$1`,
        [adminSession],
      );
    const draft = async (
      over: Record<string, unknown> = {},
    ): Promise<{ id: string; versionRecurso: number }> => {
      labels += 1;
      const r = await request(app.getHttpServer())
        .post(BASE_URL)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', KEY())
        .send({
          tipo: 'TERMINOS',
          version: `borrador-${labels}`,
          contenidoMarkdown: TEXT,
          tipoCambio: 'EDITORIAL',
          finalidades: [],
          ...over,
        });
      if (r.status !== 201) throw new Error(JSON.stringify(r.body));
      return r.body;
    };
    const publish = (
      id: string,
      match: string | undefined,
      o: { key?: string; body?: object; token?: string } = {},
    ) => {
      const r = request(app.getHttpServer())
        .post(`${BASE_URL}/${id}/publish`)
        .set('Authorization', `Bearer ${o.token ?? adminToken}`)
        .set('Idempotency-Key', o.key ?? KEY());
      if (match) r.set('If-Match', match);
      return r.send(o.body ?? { motivo: 'Corrección editorial aprobada.' });
    };
    const flags = (id: string) =>
      one(
        'SELECT es_vigente AS vigente,requiere_aceptacion AS requiere,publicada_en AS publicada,sha256,version_recurso::int AS version FROM criterika.versiones_documentos_legales WHERE id=$1',
        [id],
      );
    const current = async (tipo: string) =>
      (
        await operator.query(
          'SELECT id FROM criterika.versiones_documentos_legales WHERE tipo=$1 AND es_vigente',
          [tipo],
        )
      ).rows.map((r) => r.id as string);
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
    const OLD_TERMS = '00000000-0000-4000-8000-000000000101';
    const OLD_NOTICE = '00000000-0000-4000-8000-000000000102';

    beforeEach(async () => {
      await reset();
      await confirmIdentity();
    });

    it('publica un cambio editorial: sustituye a la vigente, conserva la anterior y no exige aceptación', async () => {
      const d = await draft();
      const r = await publish(d.id, `"v${d.versionRecurso}"`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['etag']).toBe(`"v${d.versionRecurso + 1}"`);
      expect(r.body.publicadoEn).toMatch(/Z$/);
      expect(r.body.sha256).toBe(
        createHash('sha256').update(TEXT, 'utf8').digest('hex'),
      );
      expect(await current('TERMINOS')).toEqual([d.id]);
      expect((await flags(d.id)).requiere).toBe(false);
      const old = await flags(OLD_TERMS);
      expect([old.vigente, old.publicada === null]).toEqual([false, false]);
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
        ),
      ).toBeGreaterThan(0);
    });

    it('un cambio contractual o de finalidad exige nueva aceptación y nadie acepta por el usuario', async () => {
      const contractual = await draft({ tipoCambio: 'CONTRACTUAL' });
      expect(
        (await publish(contractual.id, `"v${contractual.versionRecurso}"`))
          .status,
      ).toBe(200);
      expect((await flags(contractual.id)).requiere).toBe(true);
      const notice = await draft({
        tipo: 'AVISO_PRIVACIDAD',
        tipoCambio: 'NUEVA_FINALIDAD',
        finalidades: [
          {
            id: 'cuenta',
            descripcion: 'Finalidad ficticia presentada.',
            necesaria: true,
          },
          { id: 'ayuda', descripcion: 'Ayuda ficticia.', necesaria: true },
        ],
      });
      expect(
        (await publish(notice.id, `"v${notice.versionRecurso}"`)).status,
      ).toBe(200);
      expect((await flags(notice.id)).requiere).toBe(true);
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.aceptaciones_legales',
        ),
      ).toBe(0);
      expect(await current('AVISO_PRIVACIDAD')).toEqual([notice.id]);
    });

    it('no vuelve a publicar una versión publicada ni acepta versiones ajenas o formas inválidas', async () => {
      const d = await draft();
      expect((await publish(d.id, undefined)).status).toBe(428);
      expect((await publish(d.id, '"v99"')).status).toBe(412);
      expect((await publish(randomUUID(), '"v1"')).status).toBe(404);
      expect((await publish('no-es-uuid', '"v1"')).status).toBe(400);
      expect(
        (await publish(d.id, '"v1"', { body: { motivo: 'corto' } })).status,
      ).toBe(422);
      expect(
        (
          await publish(d.id, '"v1"', {
            body: { motivo: 'Motivo suficiente.', extra: 1 },
          })
        ).status,
      ).toBe(400);
      expect((await flags(d.id)).publicada).toBeNull();
      expect((await publish(d.id, `"v${d.versionRecurso}"`)).status).toBe(200);
      const again = await publish(d.id, `"v${d.versionRecurso + 1}"`);
      expect([again.status, again.body.code]).toEqual([409, 'STATE_CONFLICT']);
      expect(await current('TERMINOS')).toEqual([d.id]);
    });

    it('sin confirmación de identidad reciente: 403 y nada cambia', async () => {
      const d = await draft();
      await confirmIdentity("now()-interval '10 minutes'");
      const before = await count(
        'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
      );
      const r = await publish(d.id, `"v${d.versionRecurso}"`);
      expect([r.status, r.body.code]).toEqual([
        403,
        'REAUTHENTICATION_REQUIRED',
      ]);
      expect(await current('TERMINOS')).toEqual([OLD_TERMS]);
      expect((await flags(d.id)).publicada).toBeNull();
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
        ),
      ).toBe(before);
    });

    it('sin responsable, canal o domicilio configurados: 503 LEGAL_CONFIGURATION_MISSING y nada cambia', async () => {
      const d = await draft();
      const service = app.get(AdminLegalPublicationService) as unknown as {
        d: { publication: unknown };
      };
      const original = service.d.publication;
      service.d.publication = new PostgresLegalPublicationRepository({
        responsibleName: '',
        contactEmail: '',
        postalAddress: '',
      });
      try {
        const r = await publish(d.id, `"v${d.versionRecurso}"`);
        expect([r.status, r.body.code]).toEqual([
          503,
          'LEGAL_CONFIGURATION_MISSING',
        ]);
      } finally {
        service.d.publication = original;
      }
      expect(await current('TERMINOS')).toEqual([OLD_TERMS]);
      expect((await flags(d.id)).publicada).toBeNull();
    });

    it('misma clave: repite la respuesta sin publicar otra vez; con otro motivo, 409', async () => {
      const d = await draft();
      const key = KEY();
      const first = await publish(d.id, `"v${d.versionRecurso}"`, { key });
      const replay = await publish(d.id, `"v${d.versionRecurso}"`, { key });
      expect([replay.status, replay.headers['idempotency-replayed']]).toEqual([
        200,
        'true',
      ]);
      expect(replay.body).toEqual(first.body);
      expect((await flags(d.id)).version).toBe(d.versionRecurso + 1);
      const reused = await publish(d.id, `"v${d.versionRecurso}"`, {
        key,
        body: { motivo: 'Otro motivo distinto.' },
      });
      expect([reused.status, reused.body.code]).toEqual([
        409,
        'IDEMPOTENCY_KEY_REUSED',
      ]);
    });

    it('si falla la auditoría la vigente sigue siendo la anterior y la clave no se guarda', async () => {
      const d = await draft();
      const keys = await count(
        'SELECT count(*)::int AS n FROM criterika.controles_idempotencia',
      );
      const r = await failAudit(() => publish(d.id, `"v${d.versionRecurso}"`));
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await current('TERMINOS')).toEqual([OLD_TERMS]);
      expect((await flags(d.id)).publicada).toBeNull();
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.controles_idempotencia',
        ),
      ).toBe(keys);
    });

    it('dos publicaciones simultáneas del mismo tipo dejan exactamente una vigente', async () => {
      const a = await draft();
      const b = await draft();
      const results = await Promise.all([
        publish(a.id, `"v${a.versionRecurso}"`),
        publish(b.id, `"v${b.versionRecurso}"`),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect((await current('TERMINOS')).length).toBe(1);
      expect(
        await count(
          "SELECT count(*)::int AS n FROM criterika.versiones_documentos_legales WHERE tipo='TERMINOS' AND publicada_en IS NOT NULL",
        ),
      ).toBe(3);
      expect(await current('AVISO_PRIVACIDAD')).toEqual([OLD_NOTICE]);
    });

    it('una sesión de jugador no es administrativa: 401 con Bearer y sin efectos', async () => {
      const d = await draft();
      const r = await publish(d.id, `"v${d.versionRecurso}"`, {
        token: playerToken,
      });
      expect(r.status).toBe(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect((await flags(d.id)).publicada).toBeNull();
    });
  },
);
