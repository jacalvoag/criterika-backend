import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Pool } from 'pg';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { SignedDeletionLedger } from '../../src/operations/backups/deletion-ledger.js';
import { MemoryLedgerStore } from '../../src/operations/backups/testing/ledger-store.js';
import {
  RestorePrivacy,
  assertPrivacyReady,
} from '../../src/operations/backups/restore-privacy.js';
import { eraseAccount } from '../../src/operations/privacy/account-erasure.js';
import { maintenanceContext } from '../../src/operations/privacy/deletion-work.js';
const { operator, player } = legalPublicationFixture();
const exec = promisify(execFile);
it('restaura una copia real previa, reaplica eliminaciones y solo entonces abre el destino aislado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'criterika-restore-test-'));
  const bin = dirname(process.env.PSQL_BIN!);
  const original = new URL(process.env.PERSISTENCE_TEST_ADMIN_URL!);
  const targetName =
    'criterika_prueba_restore_' + randomUUID().replaceAll('-', '');
  const targetUrl = new URL(original);
  targetUrl.pathname = '/' + targetName;
  const installation = (
    await operator.query(
      'SELECT instalacion_id FROM control_sql.puerta_restauracion',
    )
  ).rows[0].instalacion_id;
  let now = new Date();
  const store = new MemoryLedgerStore(),
    ledger = new SignedDeletionLedger(
      store,
      Buffer.alloc(32, 1),
      installation,
      () => now,
    ),
    objects = new Set<string>();
  await ledger.initialize();
  const fileId = randomUUID(),
    key = 'privacy/' + fileId;
  objects.add(key);
  await operator.query(
    `INSERT INTO criterika.archivos(id,clave_objeto,uso,propietario_cuenta_id,tipo_contenido,bytes,sha256,estado) VALUES($1,$2,'AVATAR',$3,'image/png',1,$4,'ACTIVO')`,
    [fileId, key, player, Buffer.alloc(32, 6)],
  );
  const snapshotAt = new Date(+now - 1000);
  await exec(
    join(bin, 'pg_dump'),
    ['--format=custom', '--file', join(dir, 'copy.dump')],
    {
      env: {
        ...process.env,
        PGHOST: original.hostname,
        PGPORT: original.port,
        PGUSER: original.username,
        PGDATABASE: original.pathname.slice(1),
      },
      maxBuffer: 1024 * 1024,
    },
  );
  const controlId = randomUUID();
  await ledger.record({
    id: controlId,
    accountId: player,
    registeredAt: now.toISOString(),
    purgedAt: now.toISOString(),
  });
  await operator.query('CREATE DATABASE ' + targetName);
  const target = new Pool({
    connectionString: (() => {
      const u = new URL(process.env.PERSISTENCE_TEST_MAINTENANCE_URL!);
      u.pathname = '/' + targetName;
      return u.toString();
    })(),
  });
  try {
    await exec(
      join(bin, 'pg_restore'),
      ['--exit-on-error', '--dbname', targetName, join(dir, 'copy.dump')],
      {
        env: {
          ...process.env,
          PGHOST: original.hostname,
          PGPORT: original.port,
          PGUSER: original.username,
        },
        maxBuffer: 1024 * 1024,
      },
    );
    const runner = new TransactionRunner(target);
    expect(
      (
        await target.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
          player,
        ])
      ).rowCount,
    ).toBe(1);
    await expect(
      assertPrivacyReady(runner, ledger, 'db-restored'),
    ).rejects.toThrow('RESTORE_GATE_CLOSED');
    const storage = {
      delete: vi.fn(async (key: string) =>
        objects.delete(key) ? ('DELETED' as const) : ('ABSENT' as const),
      ),
    };
    const restore = new RestorePrivacy(runner, ledger, storage, 'db-restored');
    await expect(restore.apply(snapshotAt, () => now)).resolves.toMatchObject({
      status: 'RESTORE_VERIFIED',
      excluded: 1,
    });
    expect(
      (
        await target.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
          player,
        ])
      ).rowCount,
    ).toBe(0);
    expect(objects.size).toBe(0);
    await expect(
      assertPrivacyReady(runner, ledger, 'db-restored'),
    ).resolves.toBeUndefined();
    await expect(
      assertPrivacyReady(runner, ledger, 'db-other-restored'),
    ).rejects.toThrow('RESTORE_GATE_CLOSED');
    const first = (
      await target.query(
        'SELECT purga_confirmada_en,expira_en FROM criterika.controles_eliminacion WHERE id=$1',
        [controlId],
      )
    ).rows[0];
    await restore.apply(snapshotAt, () => new Date(+now + 1000));
    expect(
      (
        await target.query(
          'SELECT purga_confirmada_en,expira_en FROM criterika.controles_eliminacion WHERE id=$1',
          [controlId],
        )
      ).rows[0],
    ).toEqual(first);
    store.body = undefined;
    await expect(restore.apply(snapshotAt, () => now)).rejects.toThrow();
    expect(
      (await target.query('SELECT estado FROM control_sql.puerta_restauracion'))
        .rows[0].estado,
    ).toBe('BLOQUEADA');
  } finally {
    await target.end();
    await operator.query('DROP DATABASE ' + targetName + ' WITH (FORCE)');
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
