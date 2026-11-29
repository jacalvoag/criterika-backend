import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { PlayerProfileService } from '../../src/modules/accounts/player-profile.service.js';
import type { PlayerProfileChanges } from '../../src/modules/accounts/repositories/player-profile.repository.js';
import { PostgresAuditReadRepository } from '../../src/modules/audit/repositories/audit-read.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import {
  authHarness,
  OTHER_PLAYER_ID,
  PLAYER_ID,
} from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
const audit = new PostgresAuditReadRepository();
const service = new PlayerProfileService({
  runner: h.runner,
  profiles: h.profiles,
  states: h.states,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
});

type Session = { accessToken: string; sessionId: string };
type AuditRow = {
  id: string;
  actor_tipo: string;
  administrador_id: string | null;
  accion: string;
  recurso_tipo: string;
  recurso_id: string | null;
  ocurrido_en: Date;
  expira_en: Date;
  motivo: string | null;
  cambios_permitidos: {
    campo: string;
    anterior: unknown;
    posterior: unknown;
  }[];
  request_id: string;
  resultado: string;
  sujetos: string[];
};
const patch = async (
  actor: Session,
  changes: PlayerProfileChanges,
  expectedVersion: bigint,
  options: { key?: string; requestId?: string } = {},
) =>
  service.update(await h.authenticate(actor.accessToken), {
    changes,
    expectedVersion,
    key: options.key ?? randomUUID(),
    requestId: options.requestId ?? randomUUID(),
  });
const version = async (id = PLAYER_ID) =>
  BigInt(
    (
      await h.operator.query(
        'SELECT version::text FROM criterika.cuentas WHERE id=$1',
        [id],
      )
    ).rows[0].version,
  );
const name = async (id = PLAYER_ID) =>
  (
    await h.operator.query(
      'SELECT nombre,apellidos FROM criterika.cuentas WHERE id=$1',
      [id],
    )
  ).rows[0] as { nombre: string; apellidos: string };
/** Events about an account, oldest first; `actor` limits them to one kind of actor. */
const events = async (actor?: string, resource = PLAYER_ID) =>
  (
    await h.operator.query<AuditRow>(
      `SELECT e.id,e.actor_tipo,e.administrador_id,e.accion,e.recurso_tipo,e.recurso_id,e.ocurrido_en,
              e.expira_en,e.motivo,e.cambios_permitidos,e.request_id,e.resultado,
              coalesce(array_agg(s.cuenta_id::text) FILTER (WHERE s.cuenta_id IS NOT NULL),'{}') AS sujetos
       FROM criterika.eventos_auditoria e
       LEFT JOIN criterika.auditoria_sujetos s ON s.evento_id=e.id
       WHERE e.recurso_tipo='cuentas' AND e.recurso_id=$1 AND ($2::text IS NULL OR e.actor_tipo=$2)
       GROUP BY e.id ORDER BY e.ocurrido_en,e.id`,
      [resource, actor ?? null],
    )
  ).rows;
const playerEvents = () => events('JUGADOR');

async function waitForLockWaits(fragment: string, count: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await h.operator.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE wait_event_type='Lock' AND query LIKE $1 AND pid<>pg_backend_pid()`,
      [`%${fragment}%`],
    );
    if (rows[0].n >= count) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Las solicitudes no llegaron a esperar el bloqueo.');
}
const asAdmin = <T>(work: (tx: PoolClient) => Promise<T>) =>
  h.runner.run(
    { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
    work,
  );

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

describe('auditoría de la rectificación propia del perfil', () => {
  describe('rectificación efectiva', () => {
    it('un cambio de nombre deja un evento del titular con actor, recurso, sujeto, correlación y caducidad', async () => {
      const s = await h.login();
      const before = await version();
      const requestId = randomUUID();
      const started = new Date();
      await patch(s, { nombre: 'Nombre Distintivo' }, before, { requestId });
      const [event, ...rest] = await playerEvents();
      expect(rest).toEqual([]);
      expect(event).toMatchObject({
        actor_tipo: 'JUGADOR',
        administrador_id: null,
        accion: 'UPDATE',
        recurso_tipo: 'cuentas',
        recurso_id: PLAYER_ID,
        sujetos: [PLAYER_ID],
        request_id: requestId,
        motivo: null,
        resultado: 'CONFIRMADO',
      });
      expect(event.ocurrido_en.getTime()).toBeGreaterThanOrEqual(
        started.getTime() - 1000,
      );
      expect(event.ocurrido_en.getTime()).toBeLessThanOrEqual(Date.now());
      const days =
        (event.expira_en.getTime() - event.ocurrido_en.getTime()) / 86_400_000;
      expect(days).toBeGreaterThan(178.99);
      expect(days).toBeLessThanOrEqual(179.01);
      expect(event.cambios_permitidos).toEqual([
        { campo: 'nombre', anterior: null, posterior: null },
        {
          campo: 'version',
          anterior: Number(before),
          posterior: Number(before) + 1,
        },
      ]);
    });

    it('cambiar nombre y apellidos a la vez produce un solo evento con ambos campos', async () => {
      const s = await h.login();
      await patch(s, { nombre: 'Uno', apellidos: 'Dos' }, await version());
      const found = await playerEvents();
      expect(found).toHaveLength(1);
      expect(found[0].cambios_permitidos.map((c) => c.campo)).toEqual([
        'apellidos',
        'nombre',
        'version',
      ]);
    });

    it('solo apellidos también se registra', async () => {
      const s = await h.login();
      await patch(s, { apellidos: 'Nuevos' }, await version());
      const found = await playerEvents();
      expect(found).toHaveLength(1);
      expect(found[0].cambios_permitidos.map((c) => c.campo)).toEqual([
        'apellidos',
        'version',
      ]);
    });

    it('enviar los mismos valores solo sube la versión: no es una rectificación y no deja evento', async () => {
      const s = await h.login();
      const before = await version();
      const result = await patch(
        s,
        { nombre: 'Ana', apellidos: 'Prueba' },
        before,
      );
      expect(result).toMatchObject({ kind: 'updated', replayed: false });
      expect(await version()).toBe(before + 1n);
      expect(await playerEvents()).toEqual([]);
    });

    it('ni los nombres anteriores ni los nuevos ni otros datos personales llegan al evento', async () => {
      const s = await h.login();
      await patch(
        s,
        { nombre: 'Antiguo Distintivo', apellidos: 'Apellido Antiguo' },
        await version(),
      );
      await patch(
        s,
        { nombre: 'Nuevo Distintivo', apellidos: 'Apellido Nuevo' },
        await version(),
      );
      const found = await playerEvents();
      expect(found).toHaveLength(2);
      const stored = (
        await h.operator.query(
          'SELECT contrasena_hash FROM criterika.cuentas WHERE id=$1',
          [PLAYER_ID],
        )
      ).rows[0].contrasena_hash as string;
      const json = JSON.stringify(found);
      for (const secret of [
        'Antiguo Distintivo',
        'Apellido Antiguo',
        'Nuevo Distintivo',
        'Apellido Nuevo',
        'jugador@example.invalid',
        '2000-01-01',
        stored,
        s.accessToken,
        s.sessionId,
      ])
        expect(json).not.toContain(secret);
    });
  });

  describe('lo que no deja evento', () => {
    it('una precondición de versión rechazada (412) no deja evento ni cambio', async () => {
      const s = await h.login();
      const current = await version();
      await patch(s, { nombre: 'Vigente' }, current);
      const stale = await patch(s, { nombre: 'Tarde' }, current);
      expect(stale).toEqual({ kind: 'rejected', code: 'VERSION_CONFLICT' });
      expect(await playerEvents()).toHaveLength(1);
      expect((await name()).nombre).toBe('Vigente');
    });

    it('una sesión inactiva no deja evento', async () => {
      const s = await h.login();
      const player = await h.authenticate(s.accessToken);
      const current = await version();
      await h.asOperator([
        [
          'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
          [s.sessionId],
        ],
      ]);
      expect(
        await service.update(player, {
          changes: { nombre: 'Intruso' },
          expectedVersion: current,
          key: randomUUID(),
          requestId: randomUUID(),
        }),
      ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
      expect(await playerEvents()).toEqual([]);
    });

    it('si la transacción se revierte después de actualizar, el evento se revierte con ella', async () => {
      const s = await h.login();
      const before = await name();
      await h.asOperator([
        [
          `ALTER TABLE criterika.controles_idempotencia ADD CONSTRAINT prueba_rechaza_confirmacion
           CHECK (estado<>'CONFIRMADO') NOT VALID`,
        ],
      ]);
      try {
        await expect(
          patch(s, { nombre: 'Se revierte' }, await version()),
        ).rejects.toThrow();
      } finally {
        await h.asOperator([
          [
            'ALTER TABLE criterika.controles_idempotencia DROP CONSTRAINT prueba_rechaza_confirmacion',
          ],
        ]);
      }
      expect(await playerEvents()).toEqual([]);
      expect(await name()).toEqual(before);
    });

    it('un replay conserva un único evento y una única actualización', async () => {
      const s = await h.login();
      const start = await version();
      const key = randomUUID();
      await patch(s, { nombre: 'Única' }, start, { key });
      const replay = await patch(s, { nombre: 'Única' }, start, { key });
      expect(replay).toMatchObject({ kind: 'updated', replayed: true });
      expect(await playerEvents()).toHaveLength(1);
      expect(await version()).toBe(start + 1n);
    });

    it('la misma clave con otro cuerpo (409) no agrega eventos', async () => {
      const s = await h.login();
      const start = await version();
      const key = randomUUID();
      await patch(s, { nombre: 'Original' }, start, { key });
      expect(await patch(s, { nombre: 'Distinto' }, start, { key })).toEqual({
        kind: 'rejected',
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(await playerEvents()).toHaveLength(1);
    });
  });

  it('dos ediciones concurrentes con el mismo ETag solo dejan el evento de la ganadora', async () => {
    const s = await h.login();
    const start = await version();
    const requests = [randomUUID(), randomUUID()];
    const blocker = await h.operator.connect();
    let results: Awaited<ReturnType<typeof patch>>[];
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [PLAYER_ID],
      );
      const pending = Promise.all([
        patch(s, { nombre: 'Primera' }, start, { requestId: requests[0] }),
        patch(s, { nombre: 'Segunda' }, start, { requestId: requests[1] }),
      ]);
      await waitForLockWaits(
        'FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        2,
      );
      await blocker.query('COMMIT');
      results = await pending;
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    const winner = results.findIndex((r) => r.kind === 'updated');
    expect(results.filter((r) => r.kind === 'updated')).toHaveLength(1);
    const found = await playerEvents();
    expect(found).toHaveLength(1);
    expect(found[0].request_id).toBe(requests[winner]);
    expect((await name()).nombre).toBe(winner === 0 ? 'Primera' : 'Segunda');
  });

  describe('garantías de la base', () => {
    it('el login de aplicación no inserta, modifica ni borra eventos, ni con contexto de jugador', async () => {
      const s = await h.login();
      await patch(s, { nombre: 'Con evento' }, await version());
      const [event] = await playerEvents();
      const attempts: [string, unknown[]][] = [
        [
          `INSERT INTO criterika.eventos_auditoria(actor_tipo,accion,recurso_tipo,recurso_id,cambios_permitidos,request_id,resultado,expira_en)
           VALUES('JUGADOR','UPDATE','cuentas',$1,'[]',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')`,
          [PLAYER_ID],
        ],
        [
          "UPDATE criterika.eventos_auditoria SET resultado='RECHAZADO' WHERE id=$1",
          [event.id],
        ],
        ['DELETE FROM criterika.eventos_auditoria WHERE id=$1', [event.id]],
        [
          'INSERT INTO criterika.auditoria_sujetos VALUES($1,$2)',
          [event.id, OTHER_PLAYER_ID],
        ],
        [
          'DELETE FROM criterika.auditoria_sujetos WHERE evento_id=$1',
          [event.id],
        ],
      ];
      for (const [text, params] of attempts)
        await expect(
          h.runner.run(
            { tipo: 'JUGADOR', actorId: PLAYER_ID, requestId: randomUUID() },
            (tx) => tx.query(text, params),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      expect(await playerEvents()).toHaveLength(1);
    });

    it('un evento de jugador solo puede ser la actualización de una cuenta (restricción)', async () => {
      await expect(
        h.operator.query(
          `INSERT INTO criterika.eventos_auditoria(actor_tipo,accion,recurso_tipo,recurso_id,cambios_permitidos,request_id,resultado,expira_en)
           VALUES('JUGADOR','DELETE','otra',$1,'[]',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')`,
          [PLAYER_ID],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('un jugador no puede atribuirse ni provocar un evento sobre otra cuenta', async () => {
      const before = await name(OTHER_PLAYER_ID);
      await expect(
        h.runner.run(
          { tipo: 'JUGADOR', actorId: PLAYER_ID, requestId: randomUUID() },
          (tx) =>
            tx.query(
              "UPDATE criterika.cuentas SET nombre='Ajena',version=version+1 WHERE id=$1",
              [OTHER_PLAYER_ID],
            ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      expect(await name(OTHER_PLAYER_ID)).toEqual(before);
      expect(await events('JUGADOR', OTHER_PLAYER_ID)).toEqual([]);
    });

    it('otras escrituras propias del jugador no generan eventos de rectificación', async () => {
      const s = await h.login();
      const player = await h.authenticate(s.accessToken);
      await h.runner.run(
        { tipo: 'JUGADOR', actorId: PLAYER_ID, requestId: randomUUID() },
        (tx) =>
          tx.query(
            'UPDATE criterika.estados_jugador SET vidas_totales=vidas_totales WHERE cuenta_id=$1',
            [player.accountId],
          ),
      );
      expect(await playerEvents()).toEqual([]);
    });
  });

  describe('ediciones administrativas y de mantenimiento', () => {
    it('una edición administrativa deja un solo evento administrativo, sin duplicarse ni crear uno de jugador', async () => {
      await asAdmin((tx) =>
        tx.query(
          "UPDATE criterika.cuentas SET nombre='Corregido',version=version+1 WHERE id=$1",
          [PLAYER_ID],
        ),
      );
      const all = await events();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        actor_tipo: 'ADMINISTRADOR',
        administrador_id: ADMIN,
        sujetos: [PLAYER_ID],
      });
      expect(await playerEvents()).toEqual([]);
    });

    it('una edición de mantenimiento deja un solo evento de mantenimiento', async () => {
      const client = await h.operator.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Prueba de mantenimiento')",
        );
        await client.query(
          "UPDATE criterika.cuentas SET nombre='Mantenida',version=version+1 WHERE id=$1",
          [PLAYER_ID],
        );
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
      const all = await events();
      expect(all.map((e) => e.actor_tipo)).toEqual(['MANTENIMIENTO']);
    });

    it('una edición de contexto de sistema no deja eventos', async () => {
      await h.asOperator([
        [
          "UPDATE criterika.cuentas SET nombre='Sistema',version=version+1 WHERE id=$1",
          [PLAYER_ID],
        ],
      ]);
      expect(await events()).toEqual([]);
    });
  });

  it('la lectura administrativa devuelve el evento del jugador con su tipo y sin administrador inventado', async () => {
    const s = await h.login();
    await patch(s, { nombre: 'Para leer' }, await version());
    const [event] = await playerEvents();
    const one = await asAdmin((tx) => audit.get(tx, event.id));
    expect(one).toMatchObject({
      id: event.id,
      actorTipo: 'JUGADOR',
      administradorId: null,
      accion: 'UPDATE',
      recursoTipo: 'cuentas',
      recursoId: PLAYER_ID,
      motivo: null,
      resultado: 'CONFIRMADO',
      requestId: event.request_id,
    });
    expect(one?.cambios.map((c) => c.campo)).toEqual(['nombre', 'version']);
    const page = await asAdmin((tx) =>
      audit.list(tx, { recursoTipo: 'cuentas' }, 10),
    );
    expect(page.items.map((i) => i.id)).toContain(event.id);
    expect(
      page.items.find((i) => i.id === event.id)?.administradorId,
    ).toBeNull();
    expect(JSON.stringify(one)).not.toContain('Para leer');
  });
});
