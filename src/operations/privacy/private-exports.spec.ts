import { mkdtemp, rm, readdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateExport, purgePrivateExports } from './private-exports.js';
it('caduca desde su creación aunque se cambie mtime y conserva la copia nueva', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'criterika-export-'));
  const at = new Date();
  try {
    const old = await writePrivateExport(
      directory,
      { dato: 'Ficticio' },
      new Date(+at - 86400000),
    );
    await writePrivateExport(
      directory,
      { dato: 'Ficticio reciente' },
      new Date(+at - 1000),
    );
    await utimes(join(directory, old + '.json'), at, at);
    expect(await purgePrivateExports(directory, at)).toBe(1);
    expect(await readdir(directory)).toHaveLength(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
