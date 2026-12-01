import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import type { PoolClient } from 'pg';
import { IdempotencyStore } from '../../../src/database/idempotency-store.js';
import {
  TransactionRunner,
  type TransactionContext,
} from '../../../src/database/transaction-runner.js';
import type { MediaObjects } from '../../../src/modules/media/media-objects.port.js';
import { PlayerMediaService } from '../../../src/modules/media/player-media.service.js';
import { PostgresPlayerMediaRepository } from '../../../src/modules/media/repositories/player-media.repository.js';
import type { VerifiedPlayer } from '../../../src/modules/security/player-session-verifier.js';
import { PostgresSessionManagementRepository } from '../../../src/modules/security/repositories/session-management.repository.js';
import { FileDeletionService } from '../../../src/modules/system/file-deletion.service.js';
import type { ObjectStorage } from '../../../src/modules/system/object-storage.port.js';
import { PostgresFileDeletionRepository } from '../../../src/modules/system/repositories/file-deletion.repository.js';
import { PostgresIntegralRetentionRepository } from '../../../src/modules/system/repositories/integral-retention.repository.js';
import { authHarness, PLAYER_ID } from './auth-harness.js';

function chunk(type: string, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0);
  return Buffer.concat([head, data, crc]);
}

/** A valid 1x1 grayscale PNG; `seed` changes the pixel and the hash. */
export function png(seed: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, seed]))),
    chunk('IEND'),
  ]);
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Wait until `pid` waits on a lock; wall time is only a failure bound. */
export async function waitUntilBlocked(
  pool: { query: PoolClient['query'] },
  pid: number,
) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const { rows } = await pool.query<{ waiting: boolean }>(
      'SELECT cardinality(pg_blocking_pids($1::integer))>0 AS waiting',
      [pid],
    );
    if (rows[0]?.waiting) return;
    await pool.query('SELECT pg_sleep(0.01)');
  }
  throw new Error('EXPECTED_LOCK_WAIT_NOT_OBSERVED');
}

export interface UploadHooks {
  /** Before a player transaction starts; `call` counts from 1 per test. */
  beforeRun?: (call: number) => Promise<void> | void;
  /** After a player transaction committed; throwing simulates a lost COMMIT answer. */
  afterRun?: (call: number) => Promise<void> | void;
  /** Inside `put`, before the object lands. */
  put?: (key: string) => Promise<void> | void;
  /** After the object landed; throwing simulates a lost PUT answer. */
  afterPut?: (key: string) => Promise<void> | void;
}

const HOUR = 60 * 60_000;
const MAINTENANCE = 'Prueba de carga de avatar.';

/**
 * Real SQL, locks, sessions and idempotency around the avatar upload. Only
 * the object storage is an in-memory map, and the hooks expose the points
 * where a real process can stop or lose an answer.
 */
export function avatarUploadHarness() {
  const h = authHarness();
  const stored = new Map<string, Buffer>();
  const state = { puts: 0, calls: 0, shift: 0, hooks: {} as UploadHooks };
  const clock = () => new Date(Date.now() + state.shift);
  const runner = {
    read: <T>(work: (tx: PoolClient) => Promise<T>) => h.runner.read(work),
    async run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T> {
      const call = ++state.calls;
      await state.hooks.beforeRun?.(call);
      const result = await h.runner.run(context, work);
      await state.hooks.afterRun?.(call);
      return result;
    },
  };
  const objects: MediaObjects = {
    prefix: 'privacy/',
    async put(key, body) {
      state.puts += 1;
      await state.hooks.put?.(key);
      stored.set(key, body);
      await state.hooks.afterPut?.(key);
    },
    read: (key) =>
      stored.has(key)
        ? Promise.resolve(stored.get(key)!)
        : Promise.reject(new Error('NOT_FOUND')),
  };
  const storage: ObjectStorage = {
    delete: (key) =>
      Promise.resolve(stored.delete(key) ? 'DELETED' : 'ABSENT'),
  };
  const service = new PlayerMediaService({
    runner,
    management: new PostgresSessionManagementRepository(),
    idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
    media: new PostgresPlayerMediaRepository(),
    objects,
    clock,
  });
  const maintenance = new TransactionRunner(h.operator);
  const context = {
    tipo: 'MANTENIMIENTO',
    motivo: MAINTENANCE,
  } as const;

  return {
    h,
    service,
    stored,
    puts: () => state.puts,
    /** Moves the service clock; SQL `now()` is not affected. */
    shift: (ms: number) => (state.shift = ms),
    later: (ms = 2 * HOUR) => new Date(Date.now() + ms),
    async reset() {
      stored.clear();
      state.puts = 0;
      state.calls = 0;
      state.shift = 0;
      state.hooks = {};
      await h.reset();
    },
    setHooks(hooks: UploadHooks) {
      state.hooks = hooks;
    },
    player: async (): Promise<VerifiedPlayer> =>
      h.authenticate((await h.login()).accessToken),
    send: (player: VerifiedPlayer, key: string, upload = png(1)) =>
      service.replaceAvatar(player, {
        upload,
        key,
        requestId: randomUUID(),
      }),
    async files() {
      const { rows } = await h.operator.query<{
        id: string;
        estado: string;
        clave: string | null;
      }>(
        "SELECT id,estado,clave_objeto AS clave FROM criterika.archivos WHERE uso='AVATAR' ORDER BY creado_en,id",
      );
      return rows;
    },
    async avatar() {
      const { rows } = await h.operator.query<{ avatar: string | null }>(
        'SELECT avatar_archivo_id AS avatar FROM criterika.cuentas WHERE id=$1',
        [PLAYER_ID],
      );
      return rows[0].avatar;
    },
    async sessionExpiry(sessionId: string) {
      const { rows } = await h.operator.query<{ expira_en: Date }>(
        'SELECT expira_en FROM criterika.sesiones WHERE id=$1',
        [sessionId],
      );
      return rows[0].expira_en;
    },
    /** Retention sweep committed at `at`. */
    sweep: (at: Date) =>
      maintenance.run({ ...context, requestId: randomUUID() }, (tx) =>
        new PostgresIntegralRetentionRepository().sweepUnusedMedia(tx, at, 50),
      ),
    /** Retention sweep left open, holding its row locks until `finish`. */
    async openSweep(at: Date) {
      const client = await h.operator.connect();
      await client.query('BEGIN');
      await client.query(
        "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),$1)",
        [MAINTENANCE],
      );
      const swept =
        await new PostgresIntegralRetentionRepository().sweepUnusedMedia(
          client,
          at,
          50,
        );
      const pid = (
        await client.query<{ p: number }>('SELECT pg_backend_pid() AS p')
      ).rows[0].p;
      return {
        swept,
        pid,
        commit: () => client.query('COMMIT'),
        async finish() {
          await client.query('ROLLBACK').catch(() => undefined);
          client.release();
        },
      };
    },
    cycle: (at: Date) =>
      new FileDeletionService(
        maintenance,
        new PostgresFileDeletionRepository(),
        storage,
      ).cycle(50, () => at),
    /** Another transaction holding a row of `table`, until `finish`. */
    async holdRow(table: 'cuentas' | 'archivos', id: string) {
      const client = await h.operator.connect();
      await client.query('BEGIN');
      await client.query(
        "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
      );
      await client.query(
        `SELECT id FROM criterika.${table} WHERE id=$1 FOR UPDATE`,
        [id],
      );
      const pid = (
        await client.query<{ p: number }>('SELECT pg_backend_pid() AS p')
      ).rows[0].p;
      return {
        client,
        pid,
        async finish() {
          await client.query('ROLLBACK').catch(() => undefined);
          client.release();
        },
      };
    },
  };
}
