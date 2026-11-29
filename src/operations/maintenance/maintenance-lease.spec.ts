import type { Pool } from 'pg';
import { withMaintenanceLease } from './maintenance-lease.js';
it('no ejecuta un segundo trabajador cuando hay otro activo', async () => {
  const client = {
    query: vi.fn().mockResolvedValue({ rows: [{ locked: false }] }),
    release: vi.fn(),
  };
  const work = vi.fn();
  expect(
    await withMaintenanceLease(
      { connect: async () => client } as unknown as Pool,
      work,
    ),
  ).toMatchObject({ status: 'busy' });
  expect(work).not.toHaveBeenCalled();
  expect(client.release).toHaveBeenCalledWith(false);
});
it('libera al fallar el trabajo y descarta la conexión si no puede liberar', async () => {
  const client = {
    query: vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ locked: true }] })
      .mockRejectedValueOnce(new Error('red')),
    release: vi.fn(),
  };
  await expect(
    withMaintenanceLease(
      { connect: async () => client } as unknown as Pool,
      async () => {
        throw new Error('trabajo');
      },
    ),
  ).rejects.toThrow('MAINTENANCE_LEASE_RELEASE_FAILED');
  expect(client.release).toHaveBeenCalledWith(true);
});
