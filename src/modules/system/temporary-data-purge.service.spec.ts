import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { PostgresTemporaryDataPurgeRepository } from './repositories/temporary-data-purge.repository.js';
import { TemporaryDataPurgeService } from './temporary-data-purge.service.js';

const now = new Date('2026-11-28T12:00:00Z');
const policy = { registrationGraceMs: 600_000, challengeGraceMs: 3_600_000 };
const tx = {} as PoolClient;

function build() {
  const contexts: unknown[] = [];
  const runner = {
    run: vi.fn((context: unknown, work: (client: PoolClient) => unknown) => {
      contexts.push(context);
      return Promise.resolve(work(tx));
    }),
  } as unknown as TransactionRunner;
  const repository = {
    purgeExpiredRegistrations: vi.fn(),
    purgeInvalidatedChallenges: vi.fn(),
  };
  const service = new TemporaryDataPurgeService(
    runner,
    repository as unknown as PostgresTemporaryDataPurgeRepository,
    policy,
  );
  return { service, repository, contexts };
}

const none = { registrations: 0, challenges: 0, skipped: 0 };

describe('TemporaryDataPurgeService', () => {
  it('aplica el margen propio de cada categoría sobre el reloj recibido', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(50, () => now);
    expect(repository.purgeExpiredRegistrations).toHaveBeenCalledWith(
      tx,
      new Date('2026-11-28T11:50:00Z'),
      50,
    );
    expect(repository.purgeInvalidatedChallenges).toHaveBeenCalledWith(
      tx,
      new Date('2026-11-28T11:00:00Z'),
      50,
    );
  });

  it('usa contexto de mantenimiento con motivo en cada transacción', async () => {
    const { service, repository, contexts } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(10, () => now);
    expect(contexts).toHaveLength(2);
    for (const context of contexts)
      expect(context).toMatchObject({
        tipo: 'MANTENIMIENTO',
        motivo: expect.stringContaining('Depuración'),
      });
  });

  it('repite lotes completos y se detiene en el primero incompleto', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations
      .mockResolvedValueOnce({ registrations: 5, challenges: 7, skipped: 0 })
      .mockResolvedValueOnce({ registrations: 5, challenges: 5, skipped: 1 })
      .mockResolvedValueOnce({ registrations: 2, challenges: 2, skipped: 0 });
    repository.purgeInvalidatedChallenges.mockResolvedValueOnce(3);
    expect(await service.cycle(5, () => now)).toEqual({
      registrations: 12,
      challenges: 17,
      skipped: 1,
      partial: false,
      failures: [],
    });
    expect(repository.purgeExpiredRegistrations).toHaveBeenCalledTimes(3);
    expect(repository.purgeInvalidatedChallenges).toHaveBeenCalledTimes(1);
  });

  it('limita los lotes por ciclo y avisa que puede quedar trabajo', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(4);
    const result = await service.cycle(4, () => now);
    expect(repository.purgeInvalidatedChallenges).toHaveBeenCalledTimes(20);
    expect(result).toMatchObject({ challenges: 80, partial: true });
  });

  it('un fallo en una categoría no impide la otra y no filtra su mensaje', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations.mockRejectedValue(
      new Error('contraseña=secreto host=interno'),
    );
    repository.purgeInvalidatedChallenges.mockResolvedValue(2);
    const result = await service.cycle(10, () => now);
    expect(result).toEqual({
      registrations: 0,
      challenges: 2,
      skipped: 0,
      partial: true,
      failures: ['PURGE_REGISTRATIONS_FAILED'],
    });
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('no inicia otro lote tras una interrupción', async () => {
    const { service, repository } = build();
    const stop = new AbortController();
    repository.purgeExpiredRegistrations.mockImplementation(() => {
      stop.abort();
      return Promise.resolve({ registrations: 5, challenges: 5, skipped: 0 });
    });
    const result = await service.cycle(5, () => now, stop.signal);
    expect(repository.purgeExpiredRegistrations).toHaveBeenCalledTimes(1);
    expect(repository.purgeInvalidatedChallenges).not.toHaveBeenCalled();
    expect(result).toMatchObject({ registrations: 5, partial: true });
  });
});
