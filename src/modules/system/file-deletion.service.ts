import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { ObjectStorage } from './object-storage.port.js';
import type { PostgresFileDeletionRepository } from './repositories/file-deletion.repository.js';

export interface FileDeletionResult {
  deleted: number;
  /** Binaries already gone from storage, for example after a crash. */
  alreadyAbsent: number;
  /** Files that failed this cycle and stay `PENDIENTE_BORRADO`. */
  failed: number;
  /**
   * Due files kept pending by a justified hold. Expected and not a failure,
   * but the legal retention is not complete while any remain held.
   */
  held: number;
  /** True when work may remain: batch cap reached, abort, or a failure. */
  partial: boolean;
  /** Sanitized failure codes; never driver or storage messages. */
  failures: string[];
}

const MAX_PASSES = 20;
const MOTIVE = 'Eliminación de archivos programados para borrado.';

/**
 * Deletes scheduled files in two phases: the binary first, the `BORRADO`
 * state only after storage confirmed it. Storage runs outside any database
 * transaction. One failing file never blocks the others.
 */
export class FileDeletionService {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly repository: PostgresFileDeletionRepository,
    private readonly storage: ObjectStorage,
  ) {}

  async cycle(
    limit: number,
    clock: () => Date = () => new Date(),
    signal?: AbortSignal,
  ): Promise<FileDeletionResult> {
    const result: FileDeletionResult = {
      deleted: 0,
      alreadyAbsent: 0,
      failed: 0,
      held: 0,
      partial: false,
      failures: [],
    };
    const failedIds: string[] = [];
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      if (signal?.aborted) return { ...result, partial: true };
      let due;
      try {
        due = await this.inTransaction((tx) =>
          this.repository.listDue(tx, clock(), limit, failedIds),
        );
      } catch {
        return this.fail(result, 'FILE_LIST_FAILED');
      }
      for (const file of due) {
        if (signal?.aborted) return { ...result, partial: true };
        await this.process(file, result, failedIds, signal, clock);
      }
      if (due.length < limit) return this.countHeld(result, clock());
    }
    return { ...result, partial: true };
  }

  private async process(
    file: { id: string; objectKey: string },
    result: FileDeletionResult,
    failedIds: string[],
    signal: AbortSignal | undefined,
    clock: () => Date,
  ): Promise<void> {
    let reserved;
    try {
      reserved = await this.inTransaction((tx) =>
        this.repository.reserve(tx, file.id, clock()),
      );
    } catch {
      failedIds.push(file.id);
      result.failed += 1;
      this.fail(result, 'FILE_RESERVATION_FAILED');
      return;
    }
    if (!reserved) {
      failedIds.push(file.id);
      result.partial = true;
      return;
    }
    let outcome: 'DELETED' | 'ABSENT';
    try {
      outcome = await this.storage.delete(reserved.objectKey, signal);
    } catch {
      failedIds.push(file.id);
      result.failed += 1;
      this.fail(result, 'FILE_STORAGE_DELETE_FAILED');
      await this.defer(file.id, reserved.reservation, result);
      return;
    }
    try {
      const marked = await this.inTransaction((tx) =>
        this.repository.markDeleted(tx, file.id, reserved.reservation),
      );
      if (!marked) throw new Error('FILE_RESERVATION_CHANGED');
    } catch {
      // The binary is gone; the next run sees it as absent and marks it.
      failedIds.push(file.id);
      result.failed += 1;
      this.fail(result, 'FILE_MARK_DELETED_FAILED');
      await this.defer(file.id, reserved.reservation, result);
      return;
    }
    if (outcome === 'ABSENT') result.alreadyAbsent += 1;
    else result.deleted += 1;
  }

  private async defer(
    id: string,
    reservation: string,
    result: FileDeletionResult,
  ) {
    try {
      await this.inTransaction((tx) =>
        this.repository.retryLater(tx, id, reservation),
      );
    } catch {
      this.fail(result, 'FILE_RESERVATION_RELEASE_FAILED');
    }
  }

  private async countHeld(
    result: FileDeletionResult,
    now: Date,
  ): Promise<FileDeletionResult> {
    try {
      result.held = await this.inTransaction((tx) =>
        this.repository.countHeld(tx, now),
      );
    } catch {
      this.fail(result, 'FILE_LIST_FAILED');
    }
    return result;
  }

  private fail(result: FileDeletionResult, code: string): FileDeletionResult {
    if (!result.failures.includes(code)) result.failures.push(code);
    result.partial = true;
    return result;
  }

  private inTransaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    return this.runner.run(
      { tipo: 'MANTENIMIENTO', requestId: randomUUID(), motivo: MOTIVE },
      work,
    );
  }
}
