import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import type { MediaObjects } from '../../src/modules/media/media-objects.port.js';
import { PlayerMediaService } from '../../src/modules/media/player-media.service.js';
import { PostgresPlayerMediaRepository } from '../../src/modules/media/repositories/player-media.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness, PLAYER_ID } from './helpers/auth-harness.js';
import { waitForBlockedBy } from './helpers/observed-blocker.js';

const h = authHarness();
/** Controlled storage; SQL, locks, sessions and idempotency are real. */
const objects: MediaObjects = {
  prefix: 'privacy/',
  put: () => Promise.resolve(),
  read: () => Promise.reject(new Error('sin uso')),
};
const service = new PlayerMediaService({
  runner: h.runner,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  media: new PostgresPlayerMediaRepository(),
  objects,
});

function chunk(type: string, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0);
  return Buffer.concat([head, data, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(1, 0);
ihdr.writeUInt32BE(1, 4);
ihdr[8] = 8;
const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(Buffer.from([0, 9]))),
  chunk('IEND'),
]);

const player = async () => h.authenticate((await h.login()).accessToken);
const avatar = async () =>
  (
    await h.operator.query<{ avatar: string | null }>(
      'SELECT avatar_archivo_id AS avatar FROM criterika.cuentas WHERE id=$1',
      [PLAYER_ID],
    )
  ).rows[0].avatar;

/** Holds the account row as another transaction would, until `release`. */
async function holdAccount() {
  const holder = await h.operator.connect();
  await holder.query('BEGIN');
  await holder.query(
    "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
  );
  await holder.query(
    'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
    [PLAYER_ID],
  );
  const pid = (
    await holder.query<{ p: number }>('SELECT pg_backend_pid() AS p')
  ).rows[0].p;
  return { holder, pid };
}

beforeAll(() => h.prepare());
beforeEach(() => h.reset());
afterAll(() => h.close());

describe('avatar con esperas reales de bloqueo en PostgreSQL', () => {
  it('sesión revocada mientras espera el bloqueo de la cuenta: 401 y el avatar no cambia', async () => {
    const me = await player();
    const { holder, pid } = await holdAccount();
    try {
      const pending = service.replaceAvatar(me, {
        upload: PNG,
        key: randomUUID(),
        requestId: randomUUID(),
      });
      await waitForBlockedBy(h.operator, pid);
      await holder.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [me.sessionId],
      );
      await holder.query('COMMIT');
      expect(await pending).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect(await avatar()).toBeNull();
    const claims = await h.operator.query(
      "SELECT 1 FROM criterika.controles_idempotencia WHERE ruta_normalizada='/api/v1/me/avatar'",
    );
    expect(claims.rowCount).toBe(0);
  });

  it('dos envíos simultáneos de la misma intención: un efecto y una repetición', async () => {
    const me = await player();
    const key = randomUUID();
    const { holder, pid } = await holdAccount();
    let results: Awaited<ReturnType<typeof service.replaceAvatar>>[];
    try {
      const first = service.replaceAvatar(me, {
        upload: PNG,
        key,
        requestId: randomUUID(),
      });
      const second = service.replaceAvatar(me, {
        upload: PNG,
        key,
        requestId: randomUUID(),
      });
      await waitForBlockedBy(h.operator, pid);
      await holder.query('COMMIT');
      results = await Promise.all([first, second]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    const done = results.filter((r) => r.kind === 'replaced');
    expect(done).toHaveLength(2);
    expect(done.filter((r) => r.replayed)).toHaveLength(1);
    const ids = new Set(done.map((r) => r.media.id));
    expect(ids.size).toBe(1);
    expect(await avatar()).toBe([...ids][0]);
    // A twin that reserved before the winner confirmed hands its reservation
    // to cleanup; one that arrived later replayed without reserving.
    const files = await h.operator.query<{ estado: string }>(
      "SELECT estado FROM criterika.archivos WHERE uso='AVATAR' ORDER BY estado",
    );
    const states = files.rows.map((r) => r.estado);
    expect(states[0]).toBe('ACTIVO');
    expect(states.slice(1).every((s) => s === 'PENDIENTE_BORRADO')).toBe(true);
    expect(states.length).toBeLessThanOrEqual(2);
  });
});
