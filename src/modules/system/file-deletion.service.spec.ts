import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import { FileDeletionService } from './file-deletion.service.js';
import type { PostgresFileDeletionRepository } from './repositories/file-deletion.repository.js';

const now = new Date('2026-11-28T12:00:00Z');
const tx = {} as PoolClient;
const file = (n: number) => ({ id: `id-${n}`, objectKey: `key-${n}` });

function build() {
  const contexts: unknown[] = [];
  const runner = {
    run: vi.fn((context: unknown, work: (client: PoolClient) => unknown) => {
      contexts.push(context);
      return Promise.resolve(work(tx));
    }),
  } as unknown as TransactionRunner;
  const repository = {
    listDue: vi.fn(),
    reserve: vi.fn(async (_tx: unknown, id: string) => ({
      id,
      objectKey: 'key-' + id.split('-')[1],
      reservation: 'lease',
    })),
    markDeleted: vi.fn().mockResolvedValue(true),
    retryLater: vi.fn().mockResolvedValue(undefined),
    countHeld: vi.fn().mockResolvedValue(0),
  };
  const storage = { delete: vi.fn().mockResolvedValue('DELETED') };
  const service = new FileDeletionService(
    runner,
    repository as unknown as PostgresFileDeletionRepository,
    storage,
  );
  return { service, repository, storage, contexts };
}

describe('FileDeletionService', () => {
  it('borra el binario antes de marcar BORRADO y usa contexto de mantenimiento', async () => {
    const { service, repository, storage, contexts } = build();
    const order: string[] = [];
    repository.listDue.mockResolvedValueOnce([file(1)]);
    storage.delete.mockImplementation(() => {
      order.push('storage');
      return Promise.resolve('DELETED');
    });
    repository.markDeleted.mockImplementation(() => {
      order.push('marca');
      return Promise.resolve(true);
    });
    const result = await service.cycle(10, () => now);
    expect(order).toEqual(['storage', 'marca']);
    expect(result).toEqual({
      deleted: 1,
      alreadyAbsent: 0,
      failed: 0,
      held: 0,
      partial: false,
      failures: [],
    });
    for (const context of contexts)
      expect(context).toMatchObject({ tipo: 'MANTENIMIENTO' });
  });

  it('un fallo de almacenamiento deja el archivo pendiente y no impide los demás', async () => {
    const { service, repository, storage } = build();
    repository.listDue.mockResolvedValueOnce([file(1), file(2)]);
    storage.delete
      .mockRejectedValueOnce(new Error('credenciales=secreto'))
      .mockResolvedValueOnce('DELETED');
    const result = await service.cycle(10, () => now);
    expect(repository.markDeleted).toHaveBeenCalledTimes(1);
    expect(repository.markDeleted).toHaveBeenCalledWith(tx, 'id-2', 'lease');
    expect(result).toEqual({
      deleted: 1,
      alreadyAbsent: 0,
      failed: 1,
      held: 0,
      partial: true,
      failures: ['FILE_STORAGE_DELETE_FAILED'],
    });
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('un binario ausente converge y se cuenta aparte', async () => {
    const { service, repository, storage } = build();
    repository.listDue.mockResolvedValueOnce([file(1)]);
    storage.delete.mockResolvedValue('ABSENT');
    expect(await service.cycle(10, () => now)).toMatchObject({
      deleted: 0,
      alreadyAbsent: 1,
      partial: false,
    });
    expect(repository.markDeleted).toHaveBeenCalledOnce();
  });

  it('si falla la marca tras borrar el binario lo informa y reintenta sin repetir en el ciclo', async () => {
    const { service, repository } = build();
    repository.listDue
      .mockResolvedValueOnce([file(1)])
      .mockResolvedValueOnce([]);
    repository.markDeleted.mockRejectedValueOnce(new Error('x'));
    const result = await service.cycle(1, () => now);
    expect(result).toMatchObject({
      failed: 1,
      failures: ['FILE_MARK_DELETED_FAILED'],
      partial: true,
    });
    expect(repository.listDue).toHaveBeenLastCalledWith(tx, now, 1, ['id-1']);
  });

  it('repite lotes completos y excluye los que ya fallaron en el ciclo', async () => {
    const { service, repository, storage } = build();
    repository.listDue
      .mockResolvedValueOnce([file(1), file(2)])
      .mockResolvedValueOnce([file(3)]);
    storage.delete.mockRejectedValueOnce(new Error('x'));
    const result = await service.cycle(2, () => now);
    expect(repository.listDue).toHaveBeenCalledTimes(2);
    expect(repository.listDue).toHaveBeenNthCalledWith(2, tx, now, 2, ['id-1']);
    expect(result).toMatchObject({ deleted: 2, failed: 1 });
  });

  it('limita los lotes por ciclo y avisa que puede quedar trabajo', async () => {
    const { service, repository } = build();
    repository.listDue.mockResolvedValue([file(1)]);
    const result = await service.cycle(1, () => now);
    expect(repository.listDue).toHaveBeenCalledTimes(20);
    expect(result).toMatchObject({ deleted: 20, partial: true });
  });

  it('un fallo al listar se informa sin código del controlador', async () => {
    const { service, repository } = build();
    repository.listDue.mockRejectedValue(new Error('SQL privado'));
    const result = await service.cycle(10, () => now);
    expect(result).toEqual({
      deleted: 0,
      alreadyAbsent: 0,
      failed: 0,
      held: 0,
      partial: true,
      failures: ['FILE_LIST_FAILED'],
    });
  });

  it('no inicia otro archivo tras una interrupción', async () => {
    const { service, repository, storage } = build();
    const stop = new AbortController();
    repository.listDue.mockResolvedValueOnce([file(1), file(2)]);
    storage.delete.mockImplementation(() => {
      stop.abort();
      return Promise.resolve('DELETED');
    });
    const result = await service.cycle(10, () => now, stop.signal);
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ deleted: 1, partial: true });
  });

  it('informa los archivos retenidos por un bloqueo sin tratarlos como fallo', async () => {
    const { service, repository } = build();
    repository.listDue.mockResolvedValueOnce([]);
    repository.countHeld.mockResolvedValue(3);
    expect(await service.cycle(10, () => now)).toEqual({
      deleted: 0,
      alreadyAbsent: 0,
      failed: 0,
      held: 3,
      partial: false,
      failures: [],
    });
    expect(repository.countHeld).toHaveBeenCalledWith(tx, now);
  });
});
