import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AwsCli } from '../src/infrastructure/storage/aws-cli.js';
import { S3ObjectStorage } from '../src/infrastructure/storage/s3-object-storage.js';

describe.skipIf(process.env.S3_STORAGE_TEST !== '1')(
  'S3 compatible real por HTTP (solo loopback)',
  () => {
    it('elimina todas las versiones y marcadores sin borrar el objeto vecino', async () => {
      const endpoint = process.env.S3_TEST_ENDPOINT;
      if (!endpoint) throw new Error('Falta S3_TEST_ENDPOINT de pruebas.');
      const aws = new AwsCli(
        'us-east-1',
        endpoint,
        process.env.AWS_CLI_BIN ?? 'aws',
      );
      const bucket = 'criterika-prueba-' + randomUUID();
      const folder = await mkdtemp(join(tmpdir(), 'criterika-storage-'));
      const file = join(folder, 'contenido');
      const storage = new S3ObjectStorage(aws, bucket, 'privacy/');
      try {
        await aws.call('s3api', 'create-bucket', ['--bucket', bucket]);
        await aws.call('s3api', 'put-bucket-versioning', [
          '--bucket',
          bucket,
          '--versioning-configuration',
          'Status=Enabled',
        ]);
        await writeFile(file, 'version uno ficticia', { mode: 0o600 });
        await aws.call('s3api', 'put-object', [
          '--bucket',
          bucket,
          '--key',
          'privacy/a',
          '--body',
          file,
        ]);
        await writeFile(file, 'version dos ficticia');
        await aws.call('s3api', 'put-object', [
          '--bucket',
          bucket,
          '--key',
          'privacy/a',
          '--body',
          file,
        ]);
        await aws.call('s3api', 'put-object', [
          '--bucket',
          bucket,
          '--key',
          'privacy/ajeno',
          '--body',
          file,
        ]);
        await aws.call('s3api', 'delete-object', [
          '--bucket',
          bucket,
          '--key',
          'privacy/a',
        ]);
        expect(await storage.delete('privacy/a')).toBe('DELETED');
        expect(await storage.delete('privacy/a')).toBe('ABSENT');
        const listed = await aws.call('s3api', 'list-object-versions', [
          '--bucket',
          bucket,
        ]);
        expect(
          (listed.Versions as { Key: string }[]).map((item) => item.Key),
        ).toEqual(['privacy/ajeno']);
        expect(listed.DeleteMarkers ?? []).toEqual([]);
      } finally {
        await storage.delete('privacy/a').catch(() => undefined);
        await storage.delete('privacy/ajeno').catch(() => undefined);
        await aws
          .call('s3api', 'delete-bucket', ['--bucket', bucket])
          .catch(() => undefined);
        await rm(folder, { recursive: true, force: true });
      }
    }, 30000);
  },
);
