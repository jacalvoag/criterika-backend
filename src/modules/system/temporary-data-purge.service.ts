import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import {
  evaluateDepuracion,
  CORE_UNCOVERED_CATEGORIES,
} from './depuracion-status.js';
import type { PostgresIdempotencyRetentionRepository } from './repositories/idempotency-retention.repository.js';
import type { PostgresTaskStatusRepository } from './repositories/task-status.repository.js';
import type { PostgresSessionRetentionRepository } from './repositories/session-retention.repository.js';
import type { PostgresTemporaryDataPurgeRepository } from './repositories/temporary-data-purge.repository.js';

export interface PurgePolicy {
  /** Wait after a pending registration expires before deleting it. */
  registrationGraceMs: number;
  /** Wait after a challenge is used or expires before deleting it. */
  challengeGraceMs: number;
  /** Retention after a session expires or is revoked, whichever came first. */
  sessionRetentionMs: number;
  /** How long the mark of a retired idempotency key is kept (1 hour to 30 days). */
  idempotencyMarkRetentionMs: number;
}

export interface PurgeCycleResult {
  registrations: number;
  challenges: number;
  sessions: number;
  /** Expired idempotency rows retired into minimal, FK-free marks. */
  responses: number;
  /** Retired marks deleted at the end of their own retention. */
  marks: number;
  /**
   * Inactive sessions past retention that idempotency marks still reference.
   * While this is above zero the session retention is not fully met.
   */
  sessionsBlocked: number;
  /** Registrations held by another process; they are retried next cycle. */
  skipped: number;
  /** True when work may remain: batch cap reached, abort, or a failure. */
  partial: boolean;
  /** Sanitized failure codes; never driver messages or row data. */
  failures: string[];
}

/** Bounds one cycle so a large backlog cannot monopolize the connection. */
const MAX_BATCHES_PER_CATEGORY = 20;
const MOTIVE = 'Depuración de datos temporales vencidos.';

type Batch = {
  registrations: number;
  challenges: number;
  sessions: number;
  responses: number;
  marks: number;
  skipped: number;
  /** The batch was full, so more eligible rows may remain. */
  more: boolean;
};

/**
 * Composes the temporary-data purge and records `DEPURACION`. The recorded
 * state is `OK` only for an integral run (see `evaluateDepuracion`); success on
 * the covered subset alone is reported as `PENDIENTE`.
 */
export class TemporaryDataPurgeService {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly repository: PostgresTemporaryDataPurgeRepository,
    private readonly sessionRepository: PostgresSessionRetentionRepository,
    private readonly idempotencyRepository: PostgresIdempotencyRetentionRepository,
    private readonly statusRepository: PostgresTaskStatusRepository,
    private readonly policy: PurgePolicy,
  ) {}

  async cycle(
    limit: number,
    clock: () => Date = () => new Date(),
    signal?: AbortSignal,
  ): Promise<PurgeCycleResult> {
    const result: PurgeCycleResult = {
      registrations: 0,
      challenges: 0,
      sessions: 0,
      responses: 0,
      marks: 0,
      sessionsBlocked: 0,
      skipped: 0,
      partial: false,
      failures: [],
    };
    const cutoff = (graceMs: number) => new Date(clock().getTime() - graceMs);
    await this.drain(result, signal, 'PURGE_REGISTRATIONS_FAILED', async () => {
      const batch = await this.inTransaction((tx) =>
        this.repository.purgeExpiredRegistrations(
          tx,
          cutoff(this.policy.registrationGraceMs),
          limit,
        ),
      );
      return {
        ...batch,
        sessions: 0,
        responses: 0,
        marks: 0,
        more: batch.registrations >= limit,
      };
    });
    await this.drain(result, signal, 'PURGE_CHALLENGES_FAILED', async () => {
      const challenges = await this.inTransaction((tx) =>
        this.repository.purgeInvalidatedChallenges(
          tx,
          cutoff(this.policy.challengeGraceMs),
          limit,
        ),
      );
      return {
        registrations: 0,
        challenges,
        sessions: 0,
        responses: 0,
        marks: 0,
        skipped: 0,
        more: challenges >= limit,
      };
    });
    await this.drain(result, signal, 'PURGE_RESPONSES_FAILED', async () => {
      const responses = await this.inTransaction((tx) =>
        this.idempotencyRepository.retireExpired(
          tx,
          clock(),
          limit,
          this.policy.idempotencyMarkRetentionMs,
        ),
      );
      return {
        registrations: 0,
        challenges: 0,
        sessions: 0,
        responses,
        marks: 0,
        skipped: 0,
        more: responses >= limit,
      };
    });
    await this.drain(result, signal, 'PURGE_MARKS_FAILED', async () => {
      const marks = await this.inTransaction((tx) =>
        this.idempotencyRepository.purgeExpiredMarks(tx, clock(), limit),
      );
      return {
        registrations: 0,
        challenges: 0,
        sessions: 0,
        responses: 0,
        marks,
        skipped: 0,
        more: marks >= limit,
      };
    });
    const sessionCutoff = cutoff(this.policy.sessionRetentionMs);
    await this.drain(result, signal, 'PURGE_SESSIONS_FAILED', async () => {
      const sessions = await this.inTransaction((tx) =>
        this.sessionRepository.purgeInactiveSessions(tx, sessionCutoff, limit),
      );
      return {
        registrations: 0,
        challenges: 0,
        sessions,
        responses: 0,
        marks: 0,
        skipped: 0,
        more: sessions >= limit,
      };
    });
    if (!result.failures.includes('PURGE_SESSIONS_FAILED'))
      await this.countBlocked(result, sessionCutoff);
    await this.recordStatus(result, clock());
    return result;
  }

  private inTransaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    return this.runner.run(
      { tipo: 'MANTENIMIENTO', requestId: randomUUID(), motivo: MOTIVE },
      work,
    );
  }

  /** The recorded state never replaces the cycle result, even if it fails. */
  private async recordStatus(result: PurgeCycleResult, at: Date) {
    try {
      const outcome = evaluateDepuracion(result, CORE_UNCOVERED_CATEGORIES);
      await this.inTransaction((tx) =>
        this.statusRepository.record(tx, 'DEPURACION', outcome, at),
      );
    } catch {
      result.failures.push('PURGE_STATUS_FAILED');
      result.partial = true;
    }
  }

  private async countBlocked(
    result: PurgeCycleResult,
    cutoff: Date,
  ): Promise<void> {
    try {
      result.sessionsBlocked = await this.inTransaction((tx) =>
        this.sessionRepository.countBlockedByIdempotency(tx, cutoff),
      );
    } catch {
      result.failures.push('PURGE_SESSIONS_FAILED');
      result.partial = true;
    }
  }

  private async drain(
    result: PurgeCycleResult,
    signal: AbortSignal | undefined,
    failureCode: string,
    batch: () => Promise<Batch>,
  ): Promise<void> {
    for (let pass = 0; pass < MAX_BATCHES_PER_CATEGORY; pass += 1) {
      if (signal?.aborted) {
        result.partial = true;
        return;
      }
      let current: Batch;
      try {
        current = await batch();
      } catch {
        result.failures.push(failureCode);
        result.partial = true;
        return;
      }
      result.registrations += current.registrations;
      result.challenges += current.challenges;
      result.sessions += current.sessions;
      result.responses += current.responses;
      result.marks += current.marks;
      result.skipped += current.skipped;
      if (!current.more) return;
    }
    result.partial = true;
  }
}
