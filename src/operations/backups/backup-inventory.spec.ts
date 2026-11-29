import { BackupInventory } from './backup-inventory.js';
const at = new Date('2026-11-29T12:00:00Z'),
  old = '2026-10-01T12:00:00Z',
  account = '123456789012',
  arn = 'arn:aws:rds:mx-central-1:' + account + ':snapshot:criterika-old';
function harness(shared = false) {
  const aws = {
    call: vi.fn(
      async (
        _service: string,
        operation: string,
      ): Promise<Record<string, unknown>> => {
        switch (operation) {
          case 'describe-db-instances':
            return {
              DBInstances: [
                {
                  DBInstanceArn:
                    'arn:aws:rds:mx-central-1:' + account + ':db:criterika-dev',
                  BackupRetentionPeriod: 7,
                  EarliestRestorableTime: '2026-11-22T12:00:00Z',
                },
              ],
            };
          case 'describe-db-snapshots':
            return {
              DBSnapshots: [
                {
                  DBInstanceIdentifier: 'criterika-dev',
                  DBSnapshotIdentifier: 'criterika-old',
                  DBSnapshotArn: arn,
                  SnapshotCreateTime: old,
                  SnapshotType: 'manual',
                  Status: 'available',
                  Encrypted: true,
                },
              ],
            };
          case 'describe-db-snapshot-attributes':
            return {
              DBSnapshotAttributesResult: {
                DBSnapshotAttributes: [
                  {
                    AttributeName: 'restore',
                    AttributeValues: shared ? ['all'] : [],
                  },
                ],
              },
            };
          case 'describe-export-tasks':
            return { ExportTasks: [] };
          case 'list-object-versions':
            return { Versions: [], DeleteMarkers: [], IsTruncated: false };
          case 'delete-db-snapshot':
            return {};
          default:
            throw new Error('unexpected');
        }
      },
    ),
  };
  return {
    aws,
    inventory: new BackupInventory(
      aws,
      'criterika-dev',
      account,
      'private-backups',
      'backups/',
    ),
  };
}
it('simula por omisión y no certifica ausencia por pedir una eliminación asíncrona', async () => {
  const { aws, inventory } = harness();
  expect(await inventory.inspect(false, at)).toMatchObject({
    pending: 1,
    deleted: 0,
    oldestCopy: new Date(old),
  });
  expect(aws.call.mock.calls.some((c) => c[1] === 'delete-db-snapshot')).toBe(
    false,
  );
  expect(await inventory.inspect(true, at)).toMatchObject({
    pending: 1,
    deleted: 1,
  });
});
it('un respaldo compartido exige retirar el acceso y no se declara eliminado', async () => {
  const { aws, inventory } = harness(true);
  expect(await inventory.inspect(true, at)).toMatchObject({
    failures: ['SHARED_BACKUP_REQUIRES_RECALL'],
    deleted: 0,
  });
  expect(aws.call.mock.calls.some((c) => c[1] === 'delete-db-snapshot')).toBe(
    false,
  );
});
it('una exportación nueva no rejuvenece los datos de un snapshot viejo', async () => {
  const { aws } = harness();
  const base = aws.call.getMockImplementation()!;
  aws.call.mockImplementation(async (service: string, operation: string) => {
    if (operation === 'describe-db-snapshots') return { DBSnapshots: [] };
    if (operation === 'describe-export-tasks')
      return {
        ExportTasks: [
          {
            SourceArn: arn,
            ExportTaskIdentifier: 'run1',
            TaskStartTime: '2026-11-28T12:00:00Z',
            SnapshotTime: old,
            Status: 'COMPLETE',
            S3Bucket: 'private-backups',
            S3Prefix: 'backups/',
          },
        ],
      };
    if (operation === 'list-object-versions')
      return {
        Versions: [{ Key: 'backups/run1/file.parquet', VersionId: 'v1' }],
        DeleteMarkers: [],
        IsTruncated: false,
      };
    return base(service, operation);
  });
  expect(
    await new BackupInventory(
      aws,
      'criterika-dev',
      account,
      'private-backups',
      'backups/',
    ).inspect(false, at),
  ).toMatchObject({ oldestCopy: new Date(old), pending: 1 });
});
