import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { maintenanceFixturePool } from './helpers/maintenance-pool.js';
import { SignedDeletionLedger } from '../../src/operations/backups/deletion-ledger.js';
import { MemoryLedgerStore } from '../../src/operations/backups/testing/ledger-store.js';
import { backupsCli } from '../../src/operations/backups/backups-cli.js';
import { assertPrivacyReady } from '../../src/operations/backups/restore-privacy.js';

const { operator, runner, player } = legalPublicationFixture();
maintenanceFixturePool();
const instance = 'criterika-fixture';
const resourceId = 'db-fixture-original';
let ledger: SignedDeletionLedger;

// Only the external AWS boundary is replaced. CLI, SQL, permissions and ledger
// signatures are real; these tests never contact AWS or a shared database.
vi.mock('../../src/operations/backups/backup-runtime.js', () => ({
  backupRuntime: async () => ({
    ledger,
    resourceId,
    runningInstance: instance,
    aws: {
      call: async (_service: string, operation: string) =>
        operation === 'describe-db-snapshots'
          ? {
              DBSnapshots: [
                {
                  DBInstanceIdentifier: instance,
                  DBSnapshotArn:
                    'arn:aws:rds:mx-central-1:123456789012:snapshot:fixture',
                  SnapshotCreateTime: new Date().toISOString(),
                },
              ],
            }
          : {
              DBInstances: [
                {
                  Endpoint: { Address: process.env.DB_HOST },
                  PubliclyAccessible: false,
                },
              ],
            },
    },
  }),
}));

vi.mock('../../src/infrastructure/storage/storage-settings.js', () => ({
  privacyStorage: () => ({ delete: vi.fn() }),
}));

beforeEach(async () => {
  const connection = new URL(process.env.PERSISTENCE_TEST_MAINTENANCE_URL!);
  vi.stubEnv('MAINTENANCE_DB_USER', decodeURIComponent(connection.username));
  vi.stubEnv(
    'MAINTENANCE_DB_PASSWORD',
    decodeURIComponent(connection.password) || 'ficticia',
  );
  vi.stubEnv('PRIVACY_RDS_INSTANCE_ID', instance);
  await operator.query(`UPDATE control_sql.puerta_restauracion
    SET estado='BLOQUEADA',destino_recurso_id=NULL,registro_revision=NULL,
      registro_sha256=NULL,verificada_en=NULL WHERE singleton`);
  const { rows } = await operator.query(
    'SELECT instalacion_id FROM control_sql.puerta_restauracion WHERE singleton',
  );
  ledger = new SignedDeletionLedger(
    new MemoryLedgerStore(),
    Buffer.alloc(32, 7),
    rows[0].instalacion_id,
  );
  await ledger.initialize();
});
afterEach(() => vi.unstubAllEnvs());

it('verify-live guarda el recurso RDS y la huella con el login de mantenimiento y permite la lectura API', async () => {
  await expect(backupsCli(['verify-live'])).resolves.toEqual({
    status: 'LIVE_PRIVACY_GATE_VERIFIED',
  });
  const { rows } = await operator.query(
    'SELECT estado,destino_recurso_id,registro_revision,registro_sha256,verificada_en FROM control_sql.puerta_restauracion WHERE singleton',
  );
  const proof = await ledger.read(true);
  expect(rows[0]).toMatchObject({
    estado: 'ABIERTA',
    destino_recurso_id: resourceId,
    registro_revision: String(proof.document.revision),
    registro_sha256: proof.sha256,
    verificada_en: expect.any(Date),
  });
  await expect(
    assertPrivacyReady(runner, ledger, resourceId),
  ).resolves.toBeUndefined();
  await expect(backupsCli(['verify-live'])).resolves.toEqual({
    status: 'LIVE_PRIVACY_GATE_VERIFIED',
  });
});

it('no abre la puerta si el registro exige excluir una cuenta que sigue presente', async () => {
  await ledger.record({
    id: randomUUID(),
    accountId: player,
    registeredAt: new Date().toISOString(),
    purgedAt: null,
  });
  await expect(backupsCli(['verify-live'])).rejects.toThrow(
    'RESTORE_EXCLUSION_INCOMPLETE',
  );
  expect(
    (
      await operator.query(
        'SELECT estado FROM control_sql.puerta_restauracion WHERE singleton',
      )
    ).rows[0].estado,
  ).toBe('BLOQUEADA');
});

it('restore completa la exclusión y abre la puerta antes de cerrar su pool', async () => {
  vi.stubEnv('AWS_ACCOUNT_ID', '123456789012');
  await expect(
    backupsCli([
      'restore',
      '--snapshot',
      'fixture',
      '--target',
      'criterika-restore-fixture',
      '--apply',
    ]),
  ).resolves.toMatchObject({ status: 'RESTORE_VERIFIED', excluded: 0 });
  await expect(
    assertPrivacyReady(runner, ledger, resourceId),
  ).resolves.toBeUndefined();
});

it('restore propaga el rechazo del registro y mantiene la puerta cerrada', async () => {
  vi.stubEnv('AWS_ACCOUNT_ID', '123456789012');
  await ledger.record({
    id: randomUUID(),
    accountId: player,
    registeredAt: new Date().toISOString(),
    purgedAt: null,
  });
  await expect(
    backupsCli([
      'restore',
      '--snapshot',
      'fixture',
      '--target',
      'criterika-restore-fixture',
      '--apply',
    ]),
  ).rejects.toThrow('RESTORE_DELETION_PENDING');
  expect(
    (
      await operator.query(
        'SELECT estado FROM control_sql.puerta_restauracion WHERE singleton',
      )
    ).rows[0].estado,
  ).toBe('BLOQUEADA');
});
