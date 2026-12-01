import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WritableObjectStorage } from '../../modules/system/object-storage.port.js';
import { AwsOperationError, type AwsJsonClient } from './aws-cli.js';

/** All versions and delete markers are removed; a successful DeleteObject alone is insufficient. */
export class S3ObjectStorage implements WritableObjectStorage {
  constructor(
    private readonly aws: AwsJsonClient,
    readonly bucket: string,
    readonly prefix: string,
  ) {
    if (
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
      !prefix ||
      !prefix.endsWith('/') ||
      prefix.includes('..')
    )
      throw new AwsOperationError('S3_SCOPE_INVALID');
  }
  private check(key: string) {
    if (
      !key.startsWith(this.prefix) ||
      key.length <= this.prefix.length ||
      Buffer.byteLength(key) > 1024 ||
      Array.from(key).some(
        (c) => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127,
      ) ||
      key.split('/').some((part) => part === '..' || part === '.')
    )
      throw new AwsOperationError('S3_KEY_OUTSIDE_SCOPE');
  }
  /** Create-only (`If-None-Match: *`); the CLI needs a short-lived 0600 file, never argv bytes. */
  async put(
    key: string,
    body: Buffer,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    this.check(key);
    if (!/^[a-z]+\/[a-z0-9.+-]+$/.test(contentType))
      throw new AwsOperationError('S3_CONTENT_TYPE_INVALID');
    const dir = await mkdtemp(join(tmpdir(), 'criterika-object-'));
    const path = join(dir, 'object');
    try {
      await writeFile(path, body, { mode: 0o600 });
      await this.aws.call(
        's3api',
        'put-object',
        [
          '--bucket',
          this.bucket,
          '--key',
          key,
          '--body',
          path,
          '--content-type',
          contentType,
          '--if-none-match',
          '*',
        ],
        signal,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async delete(
    key: string,
    signal?: AbortSignal,
  ): Promise<'DELETED' | 'ABSENT'> {
    this.check(key);
    let removed = false;
    for (let round = 0; round < 20; round++) {
      const versions = await this.versions(key, signal);
      if (!versions.length) return removed ? 'DELETED' : 'ABSENT';
      for (let i = 0; i < versions.length; i += 1000) {
        const result = await this.aws.call(
          's3api',
          'delete-objects',
          [
            '--bucket',
            this.bucket,
            '--delete',
            JSON.stringify({
              Objects: versions.slice(i, i + 1000),
              Quiet: true,
            }),
          ],
          signal,
        );
        if (
          result.Errors !== undefined &&
          (!Array.isArray(result.Errors) || result.Errors.length)
        )
          throw new AwsOperationError('S3_DELETE_NOT_CONFIRMED');
        removed = true;
      }
    }
    throw new AwsOperationError('S3_DELETE_INCOMPLETE');
  }
  private async versions(key: string, signal?: AbortSignal) {
    const found: { Key: string; VersionId: string }[] = [];
    let keyMarker: string | undefined;
    let versionMarker: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = await this.aws.call(
        's3api',
        'list-object-versions',
        [
          '--bucket',
          this.bucket,
          '--prefix',
          key,
          '--max-keys',
          '1000',
          ...(keyMarker ? ['--key-marker', keyMarker] : []),
          ...(versionMarker ? ['--version-id-marker', versionMarker] : []),
        ],
        signal,
      );
      for (const name of ['Versions', 'DeleteMarkers']) {
        const values = result[name] ?? [];
        if (!Array.isArray(values))
          throw new AwsOperationError('S3_RESPONSE_INVALID');
        for (const value of values) {
          if (!value || typeof value !== 'object')
            throw new AwsOperationError('S3_RESPONSE_INVALID');
          const item = value as Record<string, unknown>;
          if (item.Key === key) {
            if (typeof item.VersionId !== 'string')
              throw new AwsOperationError('S3_RESPONSE_INVALID');
            found.push({ Key: key, VersionId: item.VersionId });
          }
        }
      }
      if (!result.IsTruncated) return found;
      if (
        typeof result.NextKeyMarker !== 'string' ||
        (result.NextKeyMarker === keyMarker &&
          result.NextVersionIdMarker === versionMarker)
      )
        throw new AwsOperationError('S3_PAGINATION_INVALID');
      keyMarker = result.NextKeyMarker;
      versionMarker =
        typeof result.NextVersionIdMarker === 'string'
          ? result.NextVersionIdMarker
          : undefined;
    }
    throw new AwsOperationError('S3_DELETE_INCOMPLETE');
  }
}
