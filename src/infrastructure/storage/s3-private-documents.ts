import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AwsJsonClient } from './aws-cli.js';
import { AwsOperationError } from './aws-cli.js';
/** Short-lived 0600 files are required by the CLI; no object bytes are passed on argv or logged. */
export class S3PrivateDocuments {
  constructor(
    private readonly aws: AwsJsonClient,
    readonly bucket: string,
    private readonly prefix = 'privacy/',
  ) {
    if (
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
      !prefix.endsWith('/') ||
      prefix.includes('..')
    )
      throw new AwsOperationError('S3_SCOPE_INVALID');
  }
  private key(key: string) {
    if (
      !key.startsWith(this.prefix) ||
      key.includes('..') ||
      Array.from(key).some(
        (c) => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127,
      ) ||
      key.length > 1024
    )
      throw new AwsOperationError('S3_KEY_OUT_OF_SCOPE');
    return key;
  }
  async read(key: string) {
    return (await this.get(key)).body;
  }
  async get(key: string) {
    this.key(key);
    const dir = await mkdtemp(join(tmpdir(), 'criterika-private-'));
    const path = join(dir, 'object');
    try {
      await writeFile(path, '', { mode: 0o600 });
      const meta = await this.aws.call('s3api', 'get-object', [
        '--bucket',
        this.bucket,
        '--key',
        key,
        path,
      ]);
      if ((await stat(path)).size > 16 * 1024 * 1024)
        throw new AwsOperationError('OBJECT_TOO_LARGE');
      return {
        body: await readFile(path),
        etag: typeof meta.ETag === 'string' ? meta.ETag : '',
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async put(
    key: string,
    body: Buffer,
    condition: { etag: string } | { create: true },
    contentType = 'application/json',
  ) {
    this.key(key);
    if (body.length > 8 * 1024 * 1024)
      throw new AwsOperationError('OBJECT_TOO_LARGE');
    const dir = await mkdtemp(join(tmpdir(), 'criterika-private-'));
    const path = join(dir, 'object');
    try {
      await writeFile(path, body, { mode: 0o600 });
      return await this.aws.call('s3api', 'put-object', [
        '--bucket',
        this.bucket,
        '--key',
        key,
        '--body',
        path,
        '--content-type',
        contentType,
        ...('etag' in condition
          ? ['--if-match', condition.etag]
          : ['--if-none-match', '*']),
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async assertPrivate() {
    const access = await this.aws.call('s3api', 'get-public-access-block', [
      '--bucket',
      this.bucket,
    ]);
    const b = access.PublicAccessBlockConfiguration as
      Record<string, unknown> | undefined;
    if (
      !b ||
      [
        'BlockPublicAcls',
        'IgnorePublicAcls',
        'BlockPublicPolicy',
        'RestrictPublicBuckets',
      ].some((k) => b[k] !== true)
    )
      throw new AwsOperationError('S3_PRIVATE_REQUIRED');
    const encryption = await this.aws.call('s3api', 'get-bucket-encryption', [
      '--bucket',
      this.bucket,
    ]);
    if (
      !Array.isArray(
        encryption.ServerSideEncryptionConfiguration &&
          (encryption.ServerSideEncryptionConfiguration as { Rules?: unknown })
            .Rules,
      )
    )
      throw new AwsOperationError('S3_ENCRYPTION_REQUIRED');
  }
}
