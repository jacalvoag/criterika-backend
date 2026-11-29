import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import type { PlayerProfileChanges } from '../../src/modules/accounts/repositories/player-profile.repository.js';
import { PlayerProfileService } from '../../src/modules/accounts/player-profile.service.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import {
  authHarness,
  OTHER_PLAYER_ID,
  PLAYER_ID,
} from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
let clockNow: (() => Date) | undefined;
const service = new PlayerProfileService({
  runner: h.runner,
  profiles: h.profiles,
  states: h.states,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  clock: () => (clockNow ? clockNow() : new Date()),
});

type Session = { accessToken: string; sessionId: string };
const patch = async (
  actor: Session,
  changes: PlayerProfileChanges,
  expectedVersion: bigint,
  key = randomUUID(),
) =>
  service.update(await h.authenticate(actor.accessToken), {
    changes,
    expectedVersion,
    key,
    requestId: randomUUID(),
  });
const row = async (id = PLAYER_ID) =>
  (
    await h.operator.query(
      `SELECT nombre,apellidos,version::text,correo_presentacion,fecha_nacimiento::text,rol,
              situacion_operativa
       FROM criterika.cuentas WHERE id=$1`,
      [id],
    )
  ).rows[0] as {
    nombre: string;
    apellidos: string;
    version: string;
    correo_presentacion: string;
    fecha_nacimiento: string;
    rol: string;
    situacion_operativa: string;
  };
const claims = async () =>
  (
    await h.operator.query(
      "SELECT count(*)::int AS n FROM criterika.controles_idempotencia WHERE metodo='PATCH'",
    )
  ).rows[0].n as number;
const auditEvents = async () =>
  (
    await h.operator.query(
      'SELECT count(*)::int AS n FROM criterika.eventos_auditoria',
    )
  ).rows[0].n as number;
const playerState = async () =>
  (
    await h.operator.query(
      'SELECT * FROM criterika.estados_jugador WHERE cuenta_id=$1',
      [PLAYER_ID],
    )
  ).rows[0];

/** Bounded wait until `count` backends are blocked on a lock in a query matching `fragment`. */
async function waitForLockWaits(fragment: string, count = 1, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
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
const ACCOUNT_LOCK = 'FROM criterika.cuentas WHERE id=$1 FOR UPDATE';

/** Holds the account row so requests queue behind it, then releases them together. */
async function withAccountHeld<T>(
  start: () => Promise<T>,
  waiters: number,
  whileHeld?: (blocker: import('pg').PoolClient) => Promise<void>,
): Promise<T> {
  const blocker = await h.operator.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
      [PLAYER_ID],
    );
    const pending = start();
    await waitForLockWaits(ACCOUNT_LOCK, waiters);
    if (whileHeld) await whileHeld(blocker);
    await blocker.query('COMMIT');
    return await pending;
  } finally {
    await blocker.query('ROLLBACK').catch(() => undefined);
    blocker.release();
  }
}

beforeAll(() => h.prepare());
beforeEach(async () => {
  clockNow = undefined;
  await h.reset();
});
afterAll(() => h.close());

describe('edición del perfil propio con PostgreSQL', () => {
  describe('actualización', () => {
    it('nombre, apellidos o ambos conservan lo no enviado y suben una versión cada vez', async () => {
      const s = await h.login();
      const start = BigInt((await row()).version);
      expect(await patch(s, { nombre: 'Zoë 𝒜' }, start)).toMatchObject({
        kind: 'updated',
        replayed: false,
        profile: {
          nombre: 'Zoë 𝒜',
          apellidos: 'Prueba',
          version: Number(start) + 1,
        },
      });
      expect(
        await patch(s, { apellidos: "O'Brien Núñez" }, start + 1n),
      ).toMatchObject({
        profile: { nombre: 'Zoë 𝒜', apellidos: "O'Brien Núñez" },
      });
      expect(
        await patch(s, { nombre: 'Ana', apellidos: 'Pérez' }, start + 2n),
      ).toMatchObject({
        profile: {
          nombre: 'Ana',
          apellidos: 'Pérez',
          version: Number(start) + 3,
        },
      });
      expect(await row()).toMatchObject({
        nombre: 'Ana',
        apellidos: 'Pérez',
        version: String(start + 3n),
      });
    });

    it('no cambia correo, fecha de nacimiento, rol, situación, estado de juego ni otra cuenta', async () => {
      const s = await h.login();
      const before = {
        me: await row(),
        state: await playerState(),
        other: await row(OTHER_PLAYER_ID),
      };
      await patch(
        s,
        { nombre: 'Nuevo', apellidos: 'Nombre' },
        BigInt(before.me.version),
      );
      const after = await row();
      expect(after).toMatchObject({
        correo_presentacion: before.me.correo_presentacion,
        fecha_nacimiento: before.me.fecha_nacimiento,
        rol: before.me.rol,
        situacion_operativa: before.me.situacion_operativa,
      });
      expect(await playerState()).toEqual(before.state);
      expect(await row(OTHER_PLAYER_ID)).toEqual(before.other);
    });

    it('una rectificación efectiva deja exactamente un evento del titular y la edición sin cambios no deja ninguno', async () => {
      const s = await h.login();
      const events = await auditEvents();
      await patch(s, { nombre: 'Con evento' }, BigInt((await row()).version));
      expect(await auditEvents()).toBe(events + 1);
      await patch(s, { nombre: 'Con evento' }, BigInt((await row()).version));
      expect(await auditEvents()).toBe(events + 1);
    });

    it('una sanción o un bloqueo no impiden rectificar nombre y apellidos', async () => {
      const s = await h.login();
      await h.runner.run(
        { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
        (tx) =>
          tx.query(
            `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
             VALUES($1,$2,'BLOQUEO','Motivo privado ficticio',$3,now()-interval '1 hour',NULL)`,
            [randomUUID(), PLAYER_ID, ADMIN],
          ),
      );
      expect(
        await patch(s, { nombre: 'Bloqueada' }, BigInt((await row()).version)),
      ).toMatchObject({
        kind: 'updated',
        profile: { nombre: 'Bloqueada', estado: 'BLOQUEADA' },
      });
    });
  });

  describe('precondición de versión', () => {
    it('versión antigua o futura: VERSION_CONFLICT, sin cambio parcial y sin reclamación guardada', async () => {
      const s = await h.login();
      const first = BigInt((await row()).version);
      await patch(s, { nombre: 'Vigente' }, first);
      const claimsBefore = await claims();
      const before = await row();
      expect(
        await patch(s, { nombre: 'Tarde', apellidos: 'Tarde' }, first),
      ).toEqual({ kind: 'rejected', code: 'VERSION_CONFLICT' });
      expect(await patch(s, { nombre: 'Tarde' }, first + 5n)).toEqual({
        kind: 'rejected',
        code: 'VERSION_CONFLICT',
      });
      expect(await row()).toEqual(before);
      expect(await claims()).toBe(claimsBefore);
    });

    it('una versión mayor que cualquier número exacto nunca coincide ni modifica', async () => {
      const s = await h.login();
      const before = await row();
      expect(await patch(s, { nombre: 'X' }, BigInt('9'.repeat(25)))).toEqual({
        kind: 'rejected',
        code: 'VERSION_CONFLICT',
      });
      expect(await row()).toEqual(before);
      expect(await claims()).toBe(0);
    });

    it('dos claves nuevas con el mismo ETag: una actualización y un conflicto de versión', async () => {
      const s = await h.login();
      const start = BigInt((await row()).version);
      const results = await withAccountHeld(
        () =>
          Promise.all([
            patch(s, { nombre: 'Primera' }, start),
            patch(s, { nombre: 'Segunda' }, start),
          ]),
        2,
      );
      expect(results.filter((r) => r.kind === 'updated')).toHaveLength(1);
      expect(results.filter((r) => r.kind === 'rejected')).toEqual([
        { kind: 'rejected', code: 'VERSION_CONFLICT' },
      ]);
      const after = await row();
      expect(after.version).toBe(String(start + 1n));
      expect(['Primera', 'Segunda']).toContain(after.nombre);
      expect(await claims()).toBe(1);
    });
  });

  describe('idempotencia', () => {
    it('misma clave y solicitud: un efecto, un incremento y replay con el cuerpo y la versión originales', async () => {
      const s = await h.login();
      const start = BigInt((await row()).version);
      const key = randomUUID();
      const first = await patch(s, { nombre: 'Única' }, start, key);
      const again = await patch(s, { nombre: 'Única' }, start, key);
      expect(first).toMatchObject({ kind: 'updated', replayed: false });
      expect(again).toMatchObject({ kind: 'updated', replayed: true });
      expect(again.kind === 'updated' && again.profile).toEqual(
        first.kind === 'updated' && first.profile,
      );
      expect((await row()).version).toBe(String(start + 1n));
      expect(await claims()).toBe(1);
    });

    it('un replay no se evalúa contra la versión actual ni revierte ediciones posteriores', async () => {
      const s = await h.login();
      const start = BigInt((await row()).version);
      const key = randomUUID();
      const first = await patch(s, { nombre: 'Uno' }, start, key);
      await patch(s, { nombre: 'Dos' }, start + 1n);
      const replay = await patch(s, { nombre: 'Uno' }, start, key);
      expect(replay).toMatchObject({
        kind: 'updated',
        replayed: true,
        profile: { nombre: 'Uno', version: Number(start) + 1 },
      });
      expect(first.kind === 'updated' && first.profile.version).toBe(
        Number(start) + 1,
      );
      expect(await row()).toMatchObject({
        nombre: 'Dos',
        version: String(start + 2n),
      });
    });

    it('la misma clave con otro cuerpo o con otra precondición es reutilización incompatible, sin segundo efecto', async () => {
      const s = await h.login();
      const start = BigInt((await row()).version);
      const key = randomUUID();
      await patch(s, { nombre: 'Original' }, start, key);
      const stored = await row();
      expect(await patch(s, { nombre: 'Distinto' }, start, key)).toEqual({
        kind: 'rejected',
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(await patch(s, { nombre: 'Original' }, start + 1n, key)).toEqual({
        kind: 'rejected',
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(
        await patch(s, { nombre: 'Original', apellidos: 'Extra' }, start, key),
      ).toEqual({
        kind: 'rejected',
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(await row()).toEqual(stored);
    });

    it('dos solicitudes simultáneas con la misma clave: un efecto y un replay', async () => {
      const s = await h.login();
      const start = BigInt((await row()).version);
      const key = randomUUID();
      const results = await withAccountHeld(
        () =>
          Promise.all([
            patch(s, { nombre: 'Gemela' }, start, key),
            patch(s, { nombre: 'Gemela' }, start, key),
          ]),
        2,
      );
      expect(
        results.map((r) => r.kind === 'updated' && r.replayed).sort(),
      ).toEqual([false, true]);
      expect((await row()).version).toBe(String(start + 1n));
      expect(await claims()).toBe(1);
    });
  });

  describe('sesión y cuenta entre la guarda y la transacción', () => {
    const cases: [string, (s: Session) => Promise<unknown>][] = [
      [
        'sesión revocada',
        (s) =>
          h.asOperator([
            [
              'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
              [s.sessionId],
            ],
          ]),
      ],
      [
        'sesión vencida',
        (s) =>
          h.asOperator([
            [
              "UPDATE criterika.sesiones SET creada_en=now()-interval '3 hours',expira_en=now()-interval '1 second' WHERE id=$1",
              [s.sessionId],
            ],
          ]),
      ],
      [
        'cuenta en cancelación',
        () =>
          h.asOperator([
            [
              "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
              [PLAYER_ID],
            ],
          ]),
      ],
    ];
    const unauthenticated = {
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    };

    it.each(cases)(
      '%s: 401 en una edición nueva, sin cambio ni reclamación',
      async (_n, change) => {
        const s = await h.login();
        const player = await h.authenticate(s.accessToken);
        const before = await row();
        await change(s);
        expect(
          await service.update(player, {
            changes: { nombre: 'Intruso' },
            expectedVersion: BigInt(before.version),
            key: randomUUID(),
            requestId: randomUUID(),
          }),
        ).toEqual(unauthenticated);
        expect(await row()).toMatchObject({
          nombre: before.nombre,
          version: before.version,
        });
        expect(await claims()).toBe(0);
      },
    );

    it.each(cases)(
      '%s: 401 también al intentar un replay, con otra clave o cuerpo',
      async (_n, change) => {
        const s = await h.login();
        const player = await h.authenticate(s.accessToken);
        const start = BigInt((await row()).version);
        const key = randomUUID();
        const input = (changes: PlayerProfileChanges, k = key) => ({
          changes,
          expectedVersion: start,
          key: k,
          requestId: randomUUID(),
        });
        expect(
          await service.update(player, input({ nombre: 'Hecha' })),
        ).toMatchObject({ kind: 'updated' });
        const stored = await row();
        await change(s);
        expect(
          await service.update(player, input({ nombre: 'Hecha' })),
        ).toEqual(unauthenticated);
        expect(await service.update(player, input({ nombre: 'Otra' }))).toEqual(
          unauthenticated,
        );
        expect(await row()).toMatchObject({
          nombre: stored.nombre,
          version: stored.version,
        });
        expect(await claims()).toBe(1);
      },
    );

    it('la sesión se revoca mientras la solicitud espera el bloqueo de la cuenta: 401 sin efecto', async () => {
      const s = await h.login();
      const before = await row();
      const result = await withAccountHeld(
        () => patch(s, { nombre: 'Tarde' }, BigInt(before.version)),
        1,
        async (blocker) => {
          await blocker.query(
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [s.sessionId],
          );
        },
      );
      expect(result).toEqual(unauthenticated);
      expect(await row()).toMatchObject({
        nombre: before.nombre,
        version: before.version,
      });
      expect(await claims()).toBe(0);
    });
  });

  describe('vencimiento de la marca durante la espera del almacén', () => {
    /** The key row is locked elsewhere; the clock crosses `expira_en` while the claim waits. */
    async function crossing(afterWait: (expiry: Date) => Date) {
      const s = await h.login();
      const start = BigInt((await row()).version);
      const key = randomUUID();
      await patch(s, { nombre: 'Marcada' }, start, key);
      const stored = await row();
      const expiry = new Date(Date.now() + 60_000);
      await h.asOperator([
        [
          "UPDATE criterika.controles_idempotencia SET expira_en=$1 WHERE metodo='PATCH'",
          [expiry],
        ],
      ]);
      let waited = false;
      clockNow = () =>
        waited ? afterWait(expiry) : new Date(expiry.getTime() - 1000);
      const blocker = await h.operator.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          "SELECT id FROM criterika.controles_idempotencia WHERE metodo='PATCH' FOR UPDATE",
        );
        const waiting = patch(s, { nombre: 'Marcada' }, start, key);
        await waitForLockWaits('FROM criterika.controles_idempotencia');
        waited = true;
        await blocker.query('COMMIT');
        return { stored, result: await waiting };
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
      }
    }

    it('si cruza el vencimiento (igualdad incluida) es STATE_CONFLICT y no repite el efecto', async () => {
      const { stored, result } = await crossing((e) => e);
      expect(result).toEqual({ kind: 'rejected', code: 'STATE_CONFLICT' });
      expect(await row()).toMatchObject({
        nombre: stored.nombre,
        version: stored.version,
      });
    });

    it('control: con la marca todavía vigente tras la misma espera, replay con el resultado original', async () => {
      const { stored, result } = await crossing(
        (e) => new Date(e.getTime() - 1),
      );
      expect(result).toMatchObject({
        kind: 'updated',
        replayed: true,
        profile: { nombre: 'Marcada' },
      });
      expect((await row()).version).toBe(stored.version);
    });
  });
});
