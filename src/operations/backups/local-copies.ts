import { COPY_REMOVAL_AGE_MS } from './backup-retention-policy.js';
import { createReadStream } from 'node:fs';
import {
  createHmac,
  createHash,
  timingSafeEqual,
  randomUUID,
} from 'node:crypto';
import {
  readdir,
  lstat,
  readFile,
  writeFile,
  unlink,
  mkdir,
  copyFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { PrivacyOperationError } from '../privacy/admin-authorization.js';
async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
/** Only registered copies in the private managed directory can produce retention evidence. */
export class LocalCopies {
  constructor(
    private readonly directory: string,
    private readonly secret: Buffer,
  ) {
    if (!directory || secret.length !== 32)
      throw new PrivacyOperationError('BACKUP_DIRECTORY_REQUIRED');
  }
  async register(source: string, originalCreatedAt: Date, at = new Date()) {
    if (!Number.isFinite(+originalCreatedAt) || +originalCreatedAt > +at)
      throw new PrivacyOperationError('BACKUP_TIME_INVALID');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if ((await lstat(this.directory)).isSymbolicLink())
      throw new PrivacyOperationError('BACKUP_DIRECTORY_INVALID');
    const sourceInfo = await lstat(source);
    if (
      !sourceInfo.isFile() ||
      sourceInfo.isSymbolicLink() ||
      sourceInfo.nlink !== 1
    )
      throw new PrivacyOperationError('BACKUP_SOURCE_INVALID');
    const sha256 = await digest(source);
    const id = randomUUID();
    const payload = JSON.stringify({
      id,
      createdAt: originalCreatedAt.toISOString(),
      sha256,
    });
    const target = join(this.directory, id + '.dump');
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await import('node:fs/promises').then((fs) => fs.chmod(target, 0o600));
    await writeFile(
      join(this.directory, id + '.json'),
      JSON.stringify({
        payload,
        mac: createHmac('sha256', this.secret).update(payload).digest('hex'),
      }),
      { flag: 'wx', mode: 0o600 },
    );
    await unlink(source);
    return { id };
  }
  async inspect(apply = false, at = new Date()) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if ((await lstat(this.directory)).isSymbolicLink())
      throw new PrivacyOperationError('BACKUP_DIRECTORY_INVALID');
    const names = await readdir(this.directory),
      valid = /^[0-9a-f-]{36}\.(json|dump)$/;
    if (names.some((n) => !valid.test(n)))
      throw new PrivacyOperationError('UNREGISTERED_LOCAL_COPY');
    let oldestCopy: Date | null = null,
      pending = 0,
      deleted = 0;
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      const path = join(this.directory, name),
        info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink())
        throw new PrivacyOperationError('BACKUP_FILE_INVALID');
      const { payload, mac } = JSON.parse(await readFile(path, 'utf8')) as {
        payload: string;
        mac: string;
      };
      const signed = Buffer.from(mac, 'hex'),
        expected = createHmac('sha256', this.secret).update(payload).digest();
      if (
        signed.length !== expected.length ||
        !timingSafeEqual(signed, expected)
      )
        throw new PrivacyOperationError('BACKUP_MANIFEST_INVALID');
      const record = JSON.parse(payload) as {
        id: string;
        createdAt: string;
        sha256: string;
      };
      if (
        record.id + '.json' !== name ||
        !Number.isFinite(Date.parse(record.createdAt))
      )
        throw new PrivacyOperationError('BACKUP_MANIFEST_INVALID');
      const binary = join(this.directory, record.id + '.dump'),
        state = await lstat(binary).catch((e: unknown) => {
          if ((e as { code: string }).code === 'ENOENT') return null;
          throw e;
        });
      if (state) {
        if (
          !state.isFile() ||
          state.isSymbolicLink() ||
          (await digest(binary)) !== record.sha256
        )
          throw new PrivacyOperationError('BACKUP_COPY_CHANGED');
        const time = new Date(record.createdAt);
        if (+time + COPY_REMOVAL_AGE_MS <= +at) {
          if (apply) {
            await unlink(binary);
            await unlink(path);
            deleted++;
            continue;
          }
          pending++;
        }
        if (!oldestCopy || time < oldestCopy) oldestCopy = time;
      } else if (apply) await unlink(path); // interrupted deletion: binary absence is reconciled
    }
    if (
      names
        .filter((n) => n.endsWith('.dump'))
        .some((n) => !names.includes(n.replace(/\.dump$/, '.json')))
    )
      throw new PrivacyOperationError('UNREGISTERED_LOCAL_COPY');
    return { oldestCopy, pending, deleted };
  }
}
