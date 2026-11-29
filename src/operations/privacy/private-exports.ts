import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, lstat, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
/** Files are internal delivery copies. Their names contain no account or case identifier. */
export async function writePrivateExport(directory: string, data: unknown) {
  if (!directory || directory === resolve('.'))
    throw new Error('EXPORT_DIRECTORY_REQUIRED');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink())
    throw new Error('EXPORT_DIRECTORY_INVALID');
  const id = randomUUID(),
    file = await open(join(directory, id + '.json'), 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(data));
  } finally {
    await file.close();
  }
  return id;
}
export async function purgePrivateExports(directory: string, at = new Date()) {
  let deleted = 0;
  for (const name of await readdir(directory).catch((error: unknown) => {
    if ((error as { code: string }).code === 'ENOENT') return [];
    throw error;
  })) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name))
      throw new Error('UNMANAGED_EXPORT_FILE');
    const path = join(directory, name),
      info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error('EXPORT_FILE_INVALID');
    if (info.mtimeMs + 86400000 <= +at) {
      await unlink(path);
      deleted++;
    }
  }
  return deleted;
}
