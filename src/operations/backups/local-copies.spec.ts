import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalCopies } from './local-copies.js';
it('usa la fecha original firmada, simula primero y rechaza copias desconocidas', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'criterika-local-copies-'));
  try {
    const source = join(dir, 'source.dump');
    await writeFile(source, 'datos ficticios de copia');
    const copies = new LocalCopies(join(dir, 'managed'), Buffer.alloc(32, 5)),
      at = new Date('2026-11-29T12:00:00Z');
    await copies.register(source, new Date('2026-10-01T12:00:00Z'), at);
    expect(await copies.inspect(false, at)).toMatchObject({
      pending: 1,
      deleted: 0,
    });
    expect(await copies.inspect(true, at)).toMatchObject({
      pending: 0,
      deleted: 1,
      oldestCopy: null,
    });
    await writeFile(join(dir, 'managed', 'unregistered.dump'), 'ficticio');
    await expect(copies.inspect(false, at)).rejects.toThrow(
      'UNREGISTERED_LOCAL_COPY',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
