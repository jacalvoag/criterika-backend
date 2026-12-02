import { randomUUID } from 'node:crypto';
import {
  avatarUploadHarness,
  deferred,
  waitUntilBlocked,
} from './helpers/avatar-upload.harness.js';
import { waitForBlockedBy } from './helpers/observed-blocker.js';

const t = avatarUploadHarness();

beforeAll(() => t.h.prepare());
beforeEach(() => t.reset());
afterAll(() => t.h.close());

/** Stops the upload right before the transaction that protects and writes. */
function pauseBeforeWrite() {
  const reached = deferred();
  const gate = deferred();
  t.setHooks({
    beforeRun: async (call) => {
      if (call !== 2) return;
      reached.resolve();
      await gate.promise;
    },
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** Stops the upload inside `put`, before the object lands. */
function pauseInPut() {
  const putting = deferred();
  const gate = deferred();
  t.setHooks({
    put: async () => {
      putting.resolve();
      await gate.promise;
    },
  });
  return { putting: putting.promise, release: () => gate.resolve() };
}

/** Every stored object is the current avatar or still pending cleanup. */
async function noOrphans() {
  const files = await t.files();
  const current = await t.avatar();
  for (const key of t.stored.keys()) {
    const file = files.find((f) => f.clave === key);
    expect(file, key).toBeDefined();
    expect(
      (file!.estado === 'ACTIVO' && file!.id === current) ||
        file!.estado === 'PENDIENTE_BORRADO' ||
        file!.estado === 'REGISTRADO',
    ).toBe(true);
  }
}

describe('R2 avatar: la reserva queda protegida durante la carga', () => {
  it('mantenimiento gana antes de proteger la reserva: la carga no llama al almacenamiento', async () => {
    const me = await t.player();
    const pause = pauseBeforeWrite();
    const pending = t.send(me, randomUUID());
    let sweep: Awaited<ReturnType<typeof t.openSweep>> | undefined;
    try {
      await pause.reached;
      expect((await t.files()).map((f) => f.estado)).toEqual(['REGISTRADO']);
      sweep = await t.openSweep(t.later());
      expect(sweep.swept).toBe(1);
      pause.release();
      // The upload waits on the row the sweep already retired.
      await waitForBlockedBy(t.h.operator, sweep.pid);
      await sweep.commit();
    } finally {
      pause.release();
      await sweep?.finish();
    }
    expect(await pending).toEqual({ kind: 'rejected', code: 'STATE_CONFLICT' });
    expect(t.puts()).toBe(0);
    expect(await t.avatar()).toBeNull();
    expect(await t.cycle(t.later())).toMatchObject({ failures: [] });
    expect((await t.files()).map((f) => f.estado)).toEqual(['BORRADO']);
    expect(t.stored.size).toBe(0);
  });

  it('la carga gana: mantenimiento no retira la reserva mientras la escritura está protegida', async () => {
    const me = await t.player();
    const pause = pauseInPut();
    const pending = t.send(me, randomUUID());
    const probe = await t.h.operator.connect();
    try {
      await pause.putting;
      const [reservation] = await t.files();
      expect(reservation.estado).toBe('REGISTRADO');
      expect(await t.sweep(t.later())).toBe(0);
      expect(await t.cycle(t.later())).toMatchObject({ failures: [] });
      expect((await t.files())[0].estado).toBe('REGISTRADO');
      // A competing writer on the reservation waits for the upload.
      await probe.query('BEGIN');
      const pid = (
        await probe.query<{ p: number }>('SELECT pg_backend_pid() AS p')
      ).rows[0].p;
      const locked = probe.query<{ estado: string }>(
        'SELECT estado FROM criterika.archivos WHERE id=$1 FOR UPDATE',
        [reservation.id],
      );
      await waitUntilBlocked(t.h.operator, pid);
      pause.release();
      expect((await locked).rows[0].estado).toBe('ACTIVO');
      await probe.query('COMMIT');
    } finally {
      pause.release();
      await probe.query('ROLLBACK').catch(() => undefined);
      probe.release();
    }
    const result = await pending;
    expect(result).toMatchObject({ kind: 'replaced', replayed: false });
    expect(t.puts()).toBe(1);
    expect(await t.cycle(t.later())).toMatchObject({ failures: [] });
    expect(t.stored.size).toBe(1);
    await noOrphans();
  });

  it('pausa que cruza el vencimiento de la reserva: no queda un objeto sin limpieza pendiente', async () => {
    const me = await t.player();
    const pause = pauseInPut();
    const pending = t.send(me, randomUUID());
    try {
      await pause.putting;
      // The upload stays inside `put` past every reservation deadline.
      t.shift(3 * 60 * 60_000);
      expect(await t.sweep(t.later(3 * 60 * 60_000))).toBe(0);
      expect(await t.cycle(t.later(3 * 60 * 60_000))).toMatchObject({
        failures: [],
      });
      expect((await t.files())[0].estado).toBe('REGISTRADO');
      pause.release();
    } finally {
      pause.release();
    }
    await pending;
    expect(t.stored.size).toBe(1);
    await noOrphans();
    expect(
      (await t.files()).every((f) =>
        ['ACTIVO', 'PENDIENTE_BORRADO'].includes(f.estado),
      ),
    ).toBe(true);
  });

  it('sesión vencida durante la espera: sin activación ni referencia nueva', async () => {
    const me = await t.player();
    const expiry = await t.sessionExpiry(me.sessionId);
    const pause = pauseBeforeWrite();
    const pending = t.send(me, randomUUID());
    let hold: Awaited<ReturnType<typeof t.holdRow>> | undefined;
    try {
      await pause.reached;
      const [reservation] = await t.files();
      hold = await t.holdRow('archivos', reservation.id);
      pause.release();
      await waitForBlockedBy(t.h.operator, hold.pid);
      // The session expires while the upload waits for the reservation.
      t.shift(expiry.getTime() - Date.now() + 60_000);
      await hold.client.query('COMMIT');
    } finally {
      pause.release();
      await hold?.finish();
    }
    expect(await pending).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(t.puts()).toBe(0);
    expect(await t.avatar()).toBeNull();
    expect((await t.files()).map((f) => f.estado)).toEqual([
      'PENDIENTE_BORRADO',
    ]);
    const confirmed = await t.h.operator.query(
      "SELECT 1 FROM criterika.controles_idempotencia WHERE ruta_normalizada='/api/v1/me/avatar'",
    );
    expect(confirmed.rowCount).toBe(0);
  });

  it('PUT con acuse perdido y compensación fallida: el objeto queda localizable y el ciclo lo retira', async () => {
    const me = await t.player();
    t.setHooks({
      afterPut: () => {
        throw new Error('PUT_ACK_LOST');
      },
      beforeRun: (call) => {
        // Call 3 is the compensation that hands the reservation to cleanup.
        if (call === 3) throw new Error('DATABASE_UNAVAILABLE');
      },
    });
    expect(await t.send(me, randomUUID())).toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
    t.setHooks({});
    expect(t.stored.size).toBe(1);
    const [key] = [...t.stored.keys()];
    expect(await t.files()).toEqual([
      expect.objectContaining({ estado: 'REGISTRADO', clave: key }),
    ]);
    expect(await t.avatar()).toBeNull();
    expect(await t.sweep(t.later())).toBe(1);
    expect(await t.cycle(t.later())).toMatchObject({
      deleted: 1,
      failures: [],
    });
    expect(t.stored.size).toBe(0);
    expect((await t.files()).map((f) => f.estado)).toEqual(['BORRADO']);
  });
});
