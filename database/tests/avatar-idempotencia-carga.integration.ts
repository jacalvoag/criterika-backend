import { randomUUID } from 'node:crypto';
import { PLAYER_ID } from './helpers/auth-harness.js';
import { avatarUploadHarness, png } from './helpers/avatar-upload.harness.js';
import { waitForBlockedBy } from './helpers/observed-blocker.js';

const t = avatarUploadHarness();

type Result = Awaited<ReturnType<typeof t.send>>;
function replaced(result: Result) {
  if (result.kind !== 'replaced')
    throw new Error(`Se esperaba reemplazo: ${result.code}`);
  return result;
}

beforeAll(() => t.h.prepare());
beforeEach(() => t.reset());
afterAll(() => t.h.close());

describe('R1 avatar: la intención se resuelve antes de escribir el objeto', () => {
  it('primera carga: un solo objeto confirmado y una sola referencia', async () => {
    const me = await t.player();
    const done = replaced(await t.send(me, randomUUID()));
    expect(done.replayed).toBe(false);
    const files = await t.files();
    expect(files).toEqual([
      { id: done.media.id, estado: 'ACTIVO', clave: expect.any(String) },
    ]);
    expect(t.puts()).toBe(1);
    expect([...t.stored.keys()]).toEqual([files[0].clave]);
    expect(await t.avatar()).toBe(done.media.id);
  });

  it('misma clave y mismo archivo tras confirmar: mismo recibo, sin otro put ni otra reserva', async () => {
    const me = await t.player();
    const key = randomUUID();
    const first = replaced(await t.send(me, key));
    const again = replaced(await t.send(me, key));
    expect(again.replayed).toBe(true);
    expect(again.media).toEqual(first.media);
    expect(t.puts()).toBe(1);
    expect(await t.files()).toHaveLength(1);
    expect(t.stored.size).toBe(1);
  });

  it('misma clave con otro archivo: conflicto y ninguna escritura adicional', async () => {
    const me = await t.player();
    const key = randomUUID();
    const first = replaced(await t.send(me, key, png(1)));
    expect(await t.send(me, key, png(2))).toEqual({
      kind: 'rejected',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(t.puts()).toBe(1);
    expect(await t.files()).toHaveLength(1);
    expect(t.stored.size).toBe(1);
    expect(await t.avatar()).toBe(first.media.id);
  });

  it('dos peticiones concurrentes con la misma intención: un único efecto confirmado', async () => {
    const me = await t.player();
    const key = randomUUID();
    const hold = await t.holdRow('cuentas', PLAYER_ID);
    let results: Result[];
    try {
      const first = t.send(me, key);
      const second = t.send(me, key);
      await waitForBlockedBy(t.h.operator, hold.pid);
      await hold.client.query('COMMIT');
      results = await Promise.all([first, second]);
    } finally {
      await hold.finish();
    }
    const done = results.map(replaced);
    expect(new Set(done.map((r) => r.media.id)).size).toBe(1);
    expect(done.filter((r) => !r.replayed)).toHaveLength(1);
    expect(t.puts()).toBe(1);
    expect(t.stored.size).toBe(1);
    const files = await t.files();
    expect(files.filter((f) => f.estado === 'ACTIVO')).toEqual([
      expect.objectContaining({ id: done[0].media.id }),
    ]);
    // A losing reservation, if any, is already handed to the cleanup.
    expect(files.filter((f) => f.estado === 'REGISTRADO')).toEqual([]);
    expect(await t.avatar()).toBe(done[0].media.id);
  });

  it('respuesta perdida tras un COMMIT confirmado: el reintento recupera el resultado y mantenimiento conserva el avatar', async () => {
    const me = await t.player();
    const key = randomUUID();
    let lostCall = 0;
    t.setHooks({
      afterRun: (call) => {
        // Call 2 confirms the upload: it commits, but the answer is lost.
        if (call === 2 && !lostCall) {
          lostCall = call;
          throw new Error('COMMIT_ACK_LOST');
        }
      },
    });
    await expect(t.send(me, key)).rejects.toThrow('COMMIT_ACK_LOST');
    t.setHooks({});
    const retry = replaced(await t.send(me, key));
    expect(retry.replayed).toBe(true);
    expect(t.puts()).toBe(1);
    const files = await t.files();
    expect(files).toEqual([
      { id: retry.media.id, estado: 'ACTIVO', clave: expect.any(String) },
    ]);
    expect(await t.avatar()).toBe(retry.media.id);
    // Maintenance after every deadline: the confirmed avatar survives.
    await t.sweep(t.later());
    expect(await t.cycle(t.later())).toMatchObject({ failures: [] });
    expect((await t.files())[0].estado).toBe('ACTIVO');
    expect(t.stored.has(files[0].clave!)).toBe(true);
    expect(await t.avatar()).toBe(retry.media.id);
  });
});
