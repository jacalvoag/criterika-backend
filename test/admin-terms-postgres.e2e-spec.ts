import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { REGISTRATION_RATE_LIMITER } from '../src/modules/auth/registration-http.controller.js';
import { TransactionRunner } from '../src/database/transaction-runner.js';
import { AdminSessionsService } from '../src/modules/security/admin-sessions.service.js';
import { RegistrationPlayerSessionsService } from '../src/modules/security/registration-player-sessions.service.js';

const integrationEnabled = process.env['ADMIN_TERMS_HTTP_TEST'] === '1';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '00000000-0000-4000-8000-0000000000c1';
const PLAYER_2 = '00000000-0000-4000-8000-0000000000c2';
const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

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

const KEY = () => randomUUID();
const input = {
  nombre: 'Privacidad',
  categoria: 'Ética',
  definicion: 'Derecho a controlar los datos propios.',
  ejemplo: 'Pedir que no se compartan tus datos.',
};

describe.skipIf(!integrationEnabled)(
  'diccionario administrativo con la aplicación real y PostgreSQL local desechable',
  () => {
    let app: INestApplication;
    let operator: Pool;
    let adminToken: string;
    let playerToken: string;
    const base = '/api/v1/admin/terms';
    const bearer = (r: request.Test, token = adminToken) =>
      r.set('Authorization', `Bearer ${token}`);
    const read = (path = '', token = adminToken) =>
      bearer(request(app.getHttpServer()).get(base + path), token);
    const send = (
      method: 'post' | 'patch' | 'delete',
      path: string,
      o: { key?: string; match?: string; body?: object; token?: string } = {},
    ) => {
      let r = bearer(
        request(app.getHttpServer())[method](base + path),
        o.token,
      ).set('Idempotency-Key', o.key ?? KEY());
      if (o.match) r = r.set('If-Match', o.match);
      return o.body ? r.send(o.body) : r;
    };
    const create = async (over: object = {}) =>
      (await send('post', '', { body: { ...input, ...over } }).expect(201))
        .body as { id: string; version: number };
    const count = async (sql: string, params: unknown[] = []) =>
      (await operator.query(sql, params)).rows[0].n as number;
    const terms = () =>
      count('SELECT count(*)::int AS n FROM criterika.terminos');
    const audits = () =>
      count('SELECT count(*)::int AS n FROM criterika.eventos_auditoria');
    const keys = () =>
      count('SELECT count(*)::int AS n FROM criterika.controles_idempotencia');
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
    /** Waits for real lock waits observed in the server, not for a fixed pause. */
    const waitUntilBlocked = async (atLeast = 1) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if ((await blockedCount()) >= atLeast) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('La operación nunca quedó esperando un bloqueo.');
    };
    const holder = async (sql: string, params: unknown[]) => {
      const client = await operator.connect();
      await client.query('BEGIN');
      await client.query(sql, params);
      return {
        client,
        release: async (commit = true) => {
          try {
            await client.query(commit ? 'COMMIT' : 'ROLLBACK');
          } finally {
            client.release();
          }
        },
      };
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
         VALUES ($1,'JUGADOR','jugador1@example.invalid','jugador1@example.invalid','$argon2id$ficticio','Ana','Prueba','2000-01-01',now())`,
        [PLAYER],
      );
      await operator.query(
        'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES ($1)',
        [PLAYER],
      );
      // The address limit has its own tests; this suite creates dozens of terms.
      const module = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(REGISTRATION_RATE_LIMITER)
        .useValue({ check: async () => ({ allowed: true as const }) })
        .compile();
      app = module.createNestApplication();
      await app.init();
      adminToken = (await issueAdmin()).accessToken;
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

    it('crear: 201 con ETag fuerte, borrador, cambios sin publicar, auditoría con el autor de la sesión y clave guardada', async () => {
      const auditBefore = await audits();
      const key = KEY();
      const r = await send('post', '', { key, body: input }).expect(201);
      expect(r.headers['etag']).toBe('"v1"');
      expect(r.headers['idempotency-replayed']).toBe('false');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        ...input,
        fuenteUrl: null,
        estado: 'BORRADOR',
        version: 1,
        tieneCambiosSinPublicar: true,
      });
      const { rows } = await operator.query(
        `SELECT actor_tipo,administrador_id,accion FROM criterika.eventos_auditoria
         WHERE recurso_id=$1`,
        [r.body.id],
      );
      expect(rows).toEqual([
        {
          actor_tipo: 'ADMINISTRADOR',
          administrador_id: ADMIN,
          accion: expect.any(String),
        },
      ]);
      expect(await audits()).toBe(auditBefore + 1);
      // Repetición: mismo resultado confirmado, sin segundo efecto ni auditoría.
      const replay = await send('post', '', { key, body: input }).expect(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(r.body);
      expect(replay.headers['etag']).toBe('"v1"');
      expect(await audits()).toBe(auditBefore + 1);
      // La misma clave con otro cuerpo es un conflicto y no escribe.
      const before = await terms();
      const other = await send('post', '', {
        key,
        body: { ...input, nombre: 'Otro' },
      });
      expect(other.status).toBe(409);
      expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await terms()).toBe(before);
    });

    it('una repetición devuelve lo confirmado originalmente, no el estado actual', async () => {
      const key = KEY();
      const created = (
        await send('post', '', {
          key,
          body: { ...input, nombre: 'Original' },
        }).expect(201)
      ).body;
      await send('patch', `/${created.id}`, {
        match: '"v1"',
        body: { nombre: 'Cambiado' },
      }).expect(200);
      const replay = await send('post', '', {
        key,
        body: { ...input, nombre: 'Original' },
      }).expect(201);
      expect(replay.body).toEqual(created);
    });

    it('detalle y lista incluyen cambios sin publicar calculados contra lo publicado', async () => {
      const t = await create({ nombre: 'Cambios reales' });
      expect(
        (await read(`/${t.id}`).expect(200)).body.tieneCambiosSinPublicar,
      ).toBe(true);
      await send('post', `/${t.id}/publish`, {
        match: '"v1"',
        body: { motivo: 'Primera publicación.' },
      }).expect(200);
      const published = (await read(`/${t.id}`).expect(200)).body;
      expect(published).toMatchObject({
        estado: 'PUBLICADO',
        version: 2,
        tieneCambiosSinPublicar: false,
      });
      expect(published).toBeDefined();
      expect((await read(`/${t.id}`)).headers['etag']).toBe('"v2"');
      // Corregir el borrador no cambia lo publicado.
      await send('patch', `/${t.id}`, {
        match: '"v2"',
        body: { definicion: 'Corrección pendiente.' },
      }).expect(200);
      expect(
        (await read(`/${t.id}`).expect(200)).body.tieneCambiosSinPublicar,
      ).toBe(true);
      const row = (
        await operator.query(
          'SELECT definicion_publicada FROM criterika.terminos WHERE id=$1',
          [t.id],
        )
      ).rows[0];
      expect(row.definicion_publicada).toBe(input.definicion);
      const listed = (await read('?q=cambios reales').expect(200)).body.items;
      expect(listed).toHaveLength(1);
      expect(listed[0].tieneCambiosSinPublicar).toBe(true);
      // Restaurar el mismo texto publicado deja de ser un cambio.
      await send('patch', `/${t.id}`, {
        match: '"v3"',
        body: { definicion: input.definicion },
      }).expect(200);
      expect(
        (await read(`/${t.id}`).expect(200)).body.tieneCambiosSinPublicar,
      ).toBe(false);
      await send('post', `/${t.id}/publish`, {
        match: '"v4"',
        body: { motivo: 'Sin diferencias reales.' },
      }).expect(200);
    });

    it('lista con cursor firmado: páginas estables, filtro ligado y cursores alterados rechazados', async () => {
      for (const n of ['Paginación A', 'Paginación B', 'Paginación C'])
        await create({ nombre: n });
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const query: string = `?q=Paginaci%C3%B3n&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const page: {
          body: { items: { id: string }[]; nextCursor: string | null };
        } = await read(query).expect(200);
        seen.push(...page.body.items.map((x) => x.id));
        cursor = page.body.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toHaveLength(3);
      expect(new Set(seen).size).toBe(3);
      expect([...seen].sort()).toEqual(seen);
      const first = (await read('?q=Paginaci%C3%B3n&limit=1').expect(200)).body
        .nextCursor as string;
      for (const bad of [
        `?q=otro&limit=1&cursor=${encodeURIComponent(first)}`,
        `?limit=1&cursor=${encodeURIComponent(first)}`,
        `?q=Paginaci%C3%B3n&limit=1&cursor=${encodeURIComponent(first.slice(0, -2) + 'AA')}`,
        '?limit=1&cursor=basura',
      ]) {
        const r = await read(bad);
        expect(r.status, bad).toBe(400);
        expect(r.body.code).toBe('INVALID_CURSOR');
      }
    });

    it('un cursor cuyo ancla se eliminó es inválido, no la primera página', async () => {
      const a = await create({ nombre: 'Ancla Z1' });
      await create({ nombre: 'Ancla Z2' });
      const cursor = (await read('?q=Ancla Z&limit=1').expect(200)).body
        .nextCursor as string;
      expect(cursor).toBeTruthy();
      const first = (await read('?q=Ancla Z&limit=1').expect(200)).body.items[0]
        .id as string;
      const anchor = first === a.id ? a : { id: first, version: 1 };
      await send('delete', `/${anchor.id}`, { match: '"v1"' }).expect(204);
      const r = await read(
        `?q=Ancla Z&limit=1&cursor=${encodeURIComponent(cursor)}`,
      );
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('INVALID_CURSOR');
    });

    it('If-Match: ausente 428, obsoleto 412, mal formado 400; nada cambia', async () => {
      const t = await create({ nombre: 'Precondiciones' });
      const auditBefore = await audits();
      expect(
        (await send('patch', `/${t.id}`, { body: { nombre: 'X' } })).status,
      ).toBe(428);
      expect(
        (
          await send('patch', `/${t.id}`, {
            match: '"v7"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(412);
      expect(
        (
          await send('patch', `/${t.id}`, {
            match: 'W/"v1"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await send('patch', `/${t.id}`, {
            match: '"v999999999999999999999999"',
            body: { nombre: 'X' },
          })
        ).status,
      ).toBe(412);
      expect((await read(`/${t.id}`)).body.nombre).toBe('Precondiciones');
      expect(await audits()).toBe(auditBefore);
    });

    it('un término inexistente es 404 y no deja clave ni auditoría', async () => {
      const keysBefore = await keys();
      const auditBefore = await audits();
      const r = await send('patch', `/${randomUUID()}`, {
        match: '"v1"',
        body: { nombre: 'X' },
      });
      expect(r.status).toBe(404);
      expect(await keys()).toBe(keysBefore);
      expect(await audits()).toBe(auditBefore);
    });

    it('publicar, deshabilitar y habilitar: motivo en la auditoría, estados válidos y conflictos de estado', async () => {
      const t = await create({ nombre: 'Ciclo de vida' });
      // Un borrador nunca publicado no se puede deshabilitar ni habilitar.
      expect(
        (
          await send('post', `/${t.id}/disable`, {
            match: '"v1"',
            body: { motivo: 'Intento sobre borrador.' },
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await send('post', `/${t.id}/enable`, {
            match: '"v1"',
            body: { motivo: 'Intento sobre borrador.' },
          })
        ).status,
      ).toBe(409);
      const pub = await send('post', `/${t.id}/publish`, {
        match: '"v1"',
        body: { motivo: '  Motivo de publicación.  ' },
      }).expect(200);
      expect(pub.body).toMatchObject({ estado: 'PUBLICADO', version: 2 });
      const dis = await send('post', `/${t.id}/disable`, {
        match: '"v2"',
        body: { motivo: 'Término retirado por revisión.' },
      }).expect(200);
      expect(dis.body).toMatchObject({ estado: 'DESHABILITADO', version: 3 });
      const ena = await send('post', `/${t.id}/enable`, {
        match: '"v3"',
        body: { motivo: 'Revisión concluida, se reactiva.' },
      }).expect(200);
      expect(ena.body).toMatchObject({ estado: 'PUBLICADO', version: 4 });
      const { rows } = await operator.query(
        `SELECT motivo FROM criterika.eventos_auditoria WHERE recurso_id=$1 AND motivo IS NOT NULL ORDER BY ocurrido_en`,
        [t.id],
      );
      expect(rows.map((r) => r.motivo)).toEqual([
        'Motivo de publicación.',
        'Término retirado por revisión.',
        'Revisión concluida, se reactiva.',
      ]);
      // Deshabilitar no borra lo desbloqueado ni lo publicado.
      const row = (
        await operator.query(
          'SELECT nombre_publicado FROM criterika.terminos WHERE id=$1',
          [t.id],
        )
      ).rows[0];
      expect(row.nombre_publicado).toBe('Ciclo de vida');
    });

    it('eliminar: borrador nunca publicado 204 y repetición 204; publicado o usado 409', async () => {
      const draft = await create({ nombre: 'Para borrar' });
      const key = KEY();
      const first = await send('delete', `/${draft.id}`, {
        key,
        match: '"v1"',
      });
      expect(first.status).toBe(204);
      expect(first.headers['idempotency-replayed']).toBe('false');
      expect((await read(`/${draft.id}`)).status).toBe(404);
      const replay = await send('delete', `/${draft.id}`, {
        key,
        match: '"v1"',
      });
      expect(replay.status).toBe(204);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      const published = await create({ nombre: 'Publicado no se borra' });
      await send('post', `/${published.id}/publish`, {
        match: '"v1"',
        body: { motivo: 'Publicación previa.' },
      }).expect(200);
      const r = await send('delete', `/${published.id}`, { match: '"v2"' });
      expect(r.status).toBe(409);
      expect(
        await count(
          'SELECT count(*)::int AS n FROM criterika.terminos WHERE id=$1',
          [published.id],
        ),
      ).toBe(1);
    });

    it('el borrado de un término vinculado a contenido es 409 y no deja rastro', async () => {
      const t = await create({ nombre: 'Vinculado' });
      const client = await operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Datos ficticios.')",
        );
        await client.query('SET LOCAL session_replication_role=replica');
        await client.query(
          `INSERT INTO criterika.unidades(id,nombre,descripcion,orden,estado) VALUES ('${id(0x900)}','U','F',9,'BORRADOR');
           INSERT INTO criterika.niveles(id,unidad_id,orden,tipo,nombre_borrador,estado) VALUES ('${id(0x901)}','${id(0x900)}',1,'NORMAL','N','BORRADOR');
           INSERT INTO criterika.nivel_terminos_borrador(nivel_id,termino_id) VALUES ('${id(0x901)}','${t.id}');`,
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      const keysBefore = await keys();
      const r = await send('delete', `/${t.id}`, { match: '"v1"' });
      expect(r.status).toBe(409);
      expect(await keys()).toBe(keysBefore);
    });

    it('sin sesión administrativa o con sesión de jugador: 401 con Bearer y sin efectos', async () => {
      const termsBefore = await terms();
      for (const token of ['basura', playerToken]) {
        const r = await send('post', '', { token, body: input });
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect((await read('', token)).status).toBe(401);
      }
      const anon = await request(app.getHttpServer())
        .post(base)
        .set('Idempotency-Key', KEY())
        .send(input);
      expect(anon.status).toBe(401);
      expect(await terms()).toBe(termsBefore);
    });

    it('sesión revocada mientras la escritura espera el bloqueo de la cuenta: 401 y sin término, clave ni auditoría', async () => {
      const extra = await issueAdmin();
      const termsBefore = await terms();
      const keysBefore = await keys();
      const auditBefore = await audits();
      const lock = await holder(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [ADMIN],
      );
      try {
        const pending = send('post', '', {
          token: extra.accessToken,
          body: input,
        }).then((r) => r);
        await waitUntilBlocked();
        await lock.client.query(
          'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
          [extra.sessionId],
        );
        await lock.release();
        const r = await pending;
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer');
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(await terms()).toBe(termsBefore);
      expect(await keys()).toBe(keysBefore);
      expect(await audits()).toBe(auditBefore);
    });

    it('una revocación de sesión concurrente espera a la escritura en curso: la escritura se confirma completa y la revocación queda después', async () => {
      const t = await create({ nombre: 'Espera de fila' });
      const extra = await issueAdmin();
      const lock = await holder(
        'SELECT id FROM criterika.terminos WHERE id=$1 FOR UPDATE',
        [t.id],
      );
      let patch: request.Response;
      try {
        const pending = send('patch', `/${t.id}`, {
          token: extra.accessToken,
          match: '"v1"',
          body: { nombre: 'Se confirma entera' },
        }).then((r) => r);
        await waitUntilBlocked();
        // La escritura ya tiene la cuenta y la sesión en modo compartido.
        const revoke = operator.query(
          'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
          [extra.sessionId],
        );
        await waitUntilBlocked(2);
        await lock.release();
        patch = await pending;
        await revoke;
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(patch.status).toBe(200);
      const row = (
        await operator.query(
          'SELECT nombre_borrador,version::int AS v FROM criterika.terminos WHERE id=$1',
          [t.id],
        )
      ).rows[0];
      expect(row).toEqual({ nombre_borrador: 'Se confirma entera', v: 2 });
      expect(
        (
          await send('patch', `/${t.id}`, {
            token: extra.accessToken,
            match: '"v2"',
            body: { nombre: 'Tras revocar' },
          })
        ).status,
      ).toBe(401);
    });

    it('dos correcciones concurrentes con la misma versión: una gana (200), la otra 412, y la versión sube una sola vez', async () => {
      const t = await create({ nombre: 'Carrera' });
      const lock = await holder(
        'SELECT id FROM criterika.terminos WHERE id=$1 FOR UPDATE',
        [t.id],
      );
      let results: request.Response[] = [];
      try {
        const a = send('patch', `/${t.id}`, {
          match: '"v1"',
          body: { definicion: 'Ganadora A' },
        }).then((r) => r);
        const b = send('patch', `/${t.id}`, {
          match: '"v1"',
          body: { definicion: 'Ganadora B' },
        }).then((r) => r);
        await waitUntilBlocked(2);
        await lock.release();
        results = await Promise.all([a, b]);
      } finally {
        await lock.release(false).catch(() => undefined);
      }
      expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([
        200, 412,
      ]);
      const row = (
        await operator.query(
          'SELECT definicion_borrador,version::int AS v FROM criterika.terminos WHERE id=$1',
          [t.id],
        )
      ).rows[0];
      expect(row.v).toBe(2);
      expect(['Ganadora A', 'Ganadora B']).toContain(row.definicion_borrador);
    });

    it('la misma clave enviada dos veces a la vez produce un solo término', async () => {
      const key = KEY();
      const before = await count(
        "SELECT count(*)::int AS n FROM criterika.terminos WHERE nombre_borrador='Clave doble'",
      );
      const results = await Promise.all([
        send('post', '', { key, body: { ...input, nombre: 'Clave doble' } }),
        send('post', '', { key, body: { ...input, nombre: 'Clave doble' } }),
      ]);
      for (const r of results) expect([201, 409]).toContain(r.status);
      expect(results.some((r) => r.status === 201)).toBe(true);
      expect(
        await count(
          "SELECT count(*)::int AS n FROM criterika.terminos WHERE nombre_borrador='Clave doble'",
        ),
      ).toBe(before + 1);
    });

    it('publicar sin definición completa de la fuente válida no es posible: el cuerpo rechaza una fuente que no es http(s)', async () => {
      const r = await send('post', '', {
        body: { ...input, fuenteUrl: 'javascript:alert(1)' },
      });
      expect(r.status).toBe(422);
      const ok = await send('post', '', {
        body: {
          ...input,
          nombre: 'Con fuente',
          fuenteUrl: 'https://example.com/fuente',
        },
      }).expect(201);
      expect(ok.body.fuenteUrl).toBe('https://example.com/fuente');
    });

    it('un jugador sigue viendo el texto publicado mientras el borrador cambia', async () => {
      const t = await create({ nombre: 'Visible al jugador' });
      await send('post', `/${t.id}/publish`, {
        match: '"v1"',
        body: { motivo: 'Para jugadores reales.' },
      }).expect(200);
      await send('patch', `/${t.id}`, {
        match: '"v2"',
        body: { nombre: 'Borrador nuevo' },
      }).expect(200);
      const row = (
        await operator.query(
          'SELECT nombre_publicado,nombre_borrador FROM criterika.terminos WHERE id=$1',
          [t.id],
        )
      ).rows[0];
      expect(row).toEqual({
        nombre_publicado: 'Visible al jugador',
        nombre_borrador: 'Borrador nuevo',
      });
    });
  },
);
