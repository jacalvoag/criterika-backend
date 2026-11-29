import {
  COPY_REMOVAL_AGE_MS,
  MAX_COPY_AGE_MS,
} from './backup-retention-policy.js';
import type { AwsJsonClient } from '../../infrastructure/storage/aws-cli.js';
import { S3ObjectStorage } from '../../infrastructure/storage/s3-object-storage.js';
import { PrivacyOperationError } from '../privacy/admin-authorization.js';
interface Snapshot {
  DBInstanceIdentifier: string;
  DBSnapshotIdentifier: string;
  DBSnapshotArn: string;
  SnapshotCreateTime: string;
  OriginalSnapshotCreateTime?: string;
  SnapshotType: string;
  Status: string;
  Encrypted: boolean;
  DBSnapshotAttributes?: unknown;
}
interface ExportTask {
  SourceArn: string;
  ExportTaskIdentifier: string;
  TaskStartTime: string;
  SnapshotTime?: string;
  Status: string;
  S3Bucket: string;
  S3Prefix?: string;
}
export interface BackupReport {
  checkedAt: Date;
  oldestCopy: Date | null;
  pending: number;
  failures: string[];
  deleted: number;
  snapshots: number;
  exports: number;
}
/** Exact instance scope; deletion is opt-in and re-inventoried before proof is issued. */
export class BackupInventory {
  constructor(
    private readonly aws: AwsJsonClient,
    private readonly instance: string,
    private readonly account: string,
    private readonly exportBucket: string,
    private readonly exportPrefix: string,
  ) {
    if (
      !/^[a-z][a-z0-9-]{0,62}$/.test(instance) ||
      !/^\d{12}$/.test(account) ||
      !exportPrefix.endsWith('/') ||
      exportPrefix.includes('..')
    )
      throw new PrivacyOperationError('BACKUP_SCOPE_INVALID');
  }
  private async pages(
    service: 'rds',
    operation: string,
    key: string,
    args: string[],
  ) {
    const items: unknown[] = [];
    let marker: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = await this.aws.call(service, operation, [
        ...args,
        ...(marker ? ['--marker', marker] : []),
      ]);
      if (!Array.isArray(result[key]))
        throw new PrivacyOperationError('BACKUP_INVENTORY_INVALID');
      items.push(...(result[key] as unknown[]));
      const next = result.Marker;
      if (next === undefined) return items;
      if (typeof next !== 'string' || next === marker)
        throw new PrivacyOperationError('BACKUP_PAGINATION_INVALID');
      marker = next;
    }
    throw new PrivacyOperationError('BACKUP_INVENTORY_LIMIT');
  }
  async inspect(apply = false, at = new Date()): Promise<BackupReport> {
    const db = await this.aws.call('rds', 'describe-db-instances', [
      '--db-instance-identifier',
      this.instance,
    ]);
    const instance = (
      db.DBInstances as
        | {
            DBInstanceArn?: string;
            BackupRetentionPeriod?: number;
            LatestRestorableTime?: string;
            EarliestRestorableTime?: string;
          }[]
        | undefined
    )?.[0];
    if (
      !instance?.DBInstanceArn?.includes(
        ':' + this.account + ':db:' + this.instance,
      )
    )
      throw new PrivacyOperationError('BACKUP_ACCOUNT_MISMATCH');
    const report: BackupReport = {
      checkedAt: at,
      oldestCopy: null,
      pending: 0,
      failures: [],
      deleted: 0,
      snapshots: 0,
      exports: 0,
    };
    if (
      !Number.isInteger(instance.BackupRetentionPeriod) ||
      instance.BackupRetentionPeriod! < 1 ||
      instance.BackupRetentionPeriod! > 30
    )
      report.failures.push('AUTOMATIC_BACKUP_RETENTION_INVALID');
    const note = (d: string) => {
      const time = new Date(d);
      if (!Number.isFinite(+time) || +time > +at)
        throw new PrivacyOperationError('BACKUP_TIME_INVALID');
      if (!report.oldestCopy || time < report.oldestCopy)
        report.oldestCopy = time;
      return time;
    };
    if (instance.EarliestRestorableTime) note(instance.EarliestRestorableTime);
    const snapshots = (await this.pages(
      'rds',
      'describe-db-snapshots',
      'DBSnapshots',
      [
        '--db-instance-identifier',
        this.instance,
        '--include-shared',
        '--include-public',
      ],
    )) as Snapshot[];
    const sourceArns = new Set<string>();
    const deleteSnapshots: string[] = [];
    const managedExportPrefixes: string[] = [];
    for (const s of snapshots) {
      if (
        s.DBInstanceIdentifier !== this.instance ||
        !s.DBSnapshotArn.includes(':' + this.account + ':snapshot:')
      )
        throw new PrivacyOperationError('BACKUP_ACCOUNT_MISMATCH');
      sourceArns.add(s.DBSnapshotArn);
      report.snapshots++;
      const origin = s.OriginalSnapshotCreateTime ?? s.SnapshotCreateTime,
        time = new Date(origin);
      if (!s.Encrypted) report.failures.push('UNENCRYPTED_BACKUP');
      const attrs = await this.aws.call(
        'rds',
        'describe-db-snapshot-attributes',
        ['--db-snapshot-identifier', s.DBSnapshotIdentifier],
      );
      const restore = (
        (
          attrs.DBSnapshotAttributesResult as
            | {
                DBSnapshotAttributes?: {
                  AttributeName: string;
                  AttributeValues: string[];
                }[];
              }
            | undefined
        )?.DBSnapshotAttributes ?? []
      ).find((a) => a.AttributeName === 'restore');
      if (restore?.AttributeValues.length) {
        report.failures.push('SHARED_BACKUP_REQUIRES_RECALL');
        note(origin);
        continue;
      }
      if (+time + COPY_REMOVAL_AGE_MS <= +at && s.SnapshotType === 'manual') {
        if (apply && s.Status === 'available') {
          deleteSnapshots.push(s.DBSnapshotIdentifier);
        }
        report.pending++; // deletion is asynchronous; only a subsequent inventory confirms absence
      } else if (+time + MAX_COPY_AGE_MS <= +at)
        report.failures.push('EXPIRED_AUTOMATIC_BACKUP');
      note(origin);
    }
    const exports = (await this.pages(
      'rds',
      'describe-export-tasks',
      'ExportTasks',
      [],
    )) as ExportTask[];
    for (const task of exports) {
      // Exports from snapshots already removed still belong to this instance only when their source is in the signed scope inventory.
      if (
        !sourceArns.has(task.SourceArn) &&
        !(
          task.S3Bucket === this.exportBucket &&
          task.S3Prefix?.startsWith(this.exportPrefix) &&
          task.SourceArn.includes(':' + this.account + ':snapshot:')
        )
      ) {
        if (
          task.S3Bucket === this.exportBucket &&
          task.S3Prefix?.startsWith(this.exportPrefix)
        )
          report.failures.push('UNATTRIBUTED_EXPORT');
        continue;
      }
      report.exports++;
      if (
        task.S3Bucket !== this.exportBucket ||
        !task.S3Prefix?.startsWith(this.exportPrefix)
      ) {
        report.failures.push('EXPORT_OUT_OF_MANAGED_SCOPE');
        continue;
      }
      managedExportPrefixes.push(
        task.S3Prefix.replace(/\/$/, '') +
          '/' +
          task.ExportTaskIdentifier +
          '/',
      );
      const time = new Date(task.SnapshotTime ?? '');
      if (!Number.isFinite(+time))
        throw new PrivacyOperationError('BACKUP_TIME_INVALID');
      if (+time + COPY_REMOVAL_AGE_MS > +at) continue;
      if (
        task.Status !== 'COMPLETE' &&
        task.Status !== 'CANCELED' &&
        task.Status !== 'FAILED'
      ) {
        report.failures.push('EXPORT_STILL_RUNNING');
        continue;
      }
      const prefix =
        task.S3Prefix.replace(/\/$/, '') +
        '/' +
        task.ExportTaskIdentifier +
        '/';
      let marker: string | undefined;
      for (let page = 0; page < 100; page++) {
        const objects = await this.aws.call('s3api', 'list-object-versions', [
          '--bucket',
          this.exportBucket,
          '--prefix',
          prefix,
          ...(marker ? ['--key-marker', marker] : []),
        ]);
        const rows = [
          ...((objects.Versions as { Key: string }[]) ?? []),
          ...((objects.DeleteMarkers as { Key: string }[]) ?? []),
        ];
        if (rows.length) {
          note(task.SnapshotTime ?? '');
          report.pending++;
          if (apply)
            for (const key of new Set(rows.map((r) => r.Key)))
              await new S3ObjectStorage(
                this.aws,
                this.exportBucket,
                this.exportPrefix,
              ).delete(key);
        }
        if (!objects.IsTruncated) break;
        if (
          typeof objects.NextKeyMarker !== 'string' ||
          objects.NextKeyMarker === marker ||
          page === 99
        )
          throw new PrivacyOperationError('BACKUP_PAGINATION_INVALID');
        marker = objects.NextKeyMarker;
      }
    }
    let keyMarker: string | undefined, versionMarker: string | undefined;
    for (let page = 0; page < 100; page++) {
      const objectPage = await this.aws.call('s3api', 'list-object-versions', [
        '--bucket',
        this.exportBucket,
        '--prefix',
        this.exportPrefix,
        ...(keyMarker ? ['--key-marker', keyMarker] : []),
        ...(versionMarker ? ['--version-id-marker', versionMarker] : []),
      ]);
      const entries = [
        ...((objectPage.Versions as { Key: string }[]) ?? []),
        ...((objectPage.DeleteMarkers as { Key: string }[]) ?? []),
      ];
      if (
        entries.some(
          (row) =>
            typeof row.Key !== 'string' ||
            !managedExportPrefixes.some((prefix) => row.Key.startsWith(prefix)),
        )
      )
        report.failures.push('UNREGISTERED_EXPORT_OBJECT');
      if (!objectPage.IsTruncated) break;
      if (typeof objectPage.NextKeyMarker !== 'string' || page === 99)
        throw new PrivacyOperationError('BACKUP_PAGINATION_INVALID');
      if (
        objectPage.NextKeyMarker === keyMarker &&
        objectPage.NextVersionIdMarker === versionMarker
      )
        throw new PrivacyOperationError('BACKUP_PAGINATION_INVALID');
      keyMarker = objectPage.NextKeyMarker;
      versionMarker =
        typeof objectPage.NextVersionIdMarker === 'string'
          ? objectPage.NextVersionIdMarker
          : undefined;
    }
    if (apply && !report.failures.length)
      for (const id of deleteSnapshots) {
        await this.aws.call('rds', 'delete-db-snapshot', [
          '--db-snapshot-identifier',
          id,
        ]);
        report.deleted++;
      }
    return report;
  }
}
