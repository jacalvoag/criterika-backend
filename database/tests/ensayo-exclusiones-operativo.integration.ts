import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { maintenanceFixturePool } from './helpers/maintenance-pool.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { SignedDeletionLedger } from '../../src/operations/backups/deletion-ledger.js';
import {
  RestorePrivacy,
  assertPrivacyReady,
} from '../../src/operations/backups/restore-privacy.js';
import { eraseAccount } from '../../src/operations/privacy/account-erasure.js';
import {
  eraseAccountObjects,
  maintenanceContext,
} from '../../src/operations/privacy/deletion-work.js';
import { withMaintenanceLease } from '../../src/operations/maintenance/maintenance-lease.js';

const { operator } = legalPublicationFixture();
const pool = maintenanceFixturePool();

it('el ensayo operativo recupera solo el fixture y reaplica la exclusión con firma y permisos reales', async () => {
  const probe = await import(
    new URL('../../deploy/privacy/restore-exclusion-probe.mjs', import.meta.url)
      .href
  );
  const directory = await mkdtemp(join(tmpdir(), 'criterika-probe-sql-'));
  const objects = new Set<string>([probe.fixtureKey]);
  const calls: string[] = [];
  const storage = {
    delete: async (key: string) => {
      expect(key).toBe(probe.fixtureKey);
      calls.push(key);
      return objects.delete(key) ? ('DELETED' as const) : ('ABSENT' as const);
    },
  };
  try {
    const installation = (
      await pool.query(
        'SELECT instalacion_id FROM control_sql.puerta_restauracion',
      )
    ).rows[0].instalacion_id;
    const progress: string[] = [];
    const result = await withMaintenanceLease(pool, () =>
      probe.exercise({
        operator,
        pool,
        runner: new TransactionRunner(pool),
        storage,
        store: new probe.ProbeLedgerFile(join(directory, 'ledger.json')),
        directory,
        installation,
        resourceId: 'db-probe-local',
        modules: {
          SignedDeletionLedger,
          RestorePrivacy,
          assertPrivacyReady,
          eraseAccount,
          eraseAccountObjects,
          maintenanceContext,
        },
        progress: (stage: string) => progress.push(stage),
      }),
    );
    expect(result).toMatchObject({
      status: 'RESTORE_EXCLUSION_PROBE_OK',
      excluded: 1,
      accountAbsent: true,
      objectVersionsAbsent: true,
      retryPreservesDates: true,
      wrongResourceRejected: true,
      alteredLedgerRejected: true,
      missingLedgerRejected: true,
      otherAccountsUnchanged: true,
      productionLedgerModified: false,
      gate: 'BLOQUEADA',
    });
    expect(progress).toEqual([
      'CREAR_CUENTA_FICTICIA',
      'ELIMINAR_CUENTA_Y_ARCHIVO',
      'RECUPERAR_COPIA_LOGICA_FICTICIA',
      'REAPLICAR_EXCLUSION',
      'RECHAZAR_REGISTRO_ALTERADO_Y_AUSENTE',
    ]);
    expect(objects.size).toBe(0);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(
      (await pool.query('SELECT estado FROM control_sql.puerta_restauracion'))
        .rows[0].estado,
    ).toBe('BLOQUEADA');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
