import { randomUUID } from 'node:crypto';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { TemporaryDataPurgeService } from './temporary-data-purge.service.js';
import type { PostgresIntegralRetentionRepository } from './repositories/integral-retention.repository.js';
import type { PostgresTaskStatusRepository } from './repositories/task-status.repository.js';
import type { FileDeletionService } from './file-deletion.service.js';

export interface ControlRetention {
  cycle(): Promise<{ pending: number; failures: string[] }>;
}
/** One final task outcome, after every category and the physical deletion phase. */
export class IntegralRetentionService {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly core: TemporaryDataPurgeService,
    private readonly repository: PostgresIntegralRetentionRepository,
    private readonly status: PostgresTaskStatusRepository,
    private readonly files?: FileDeletionService,
    private readonly controls?: ControlRetention,
  ) {}
  async cycle(limit: number, clock = () => new Date(), signal?: AbortSignal) {
    const base = await this.core.cycle(limit, clock, signal);
    const result = {
      ...base,
      ips: 0,
      cases: 0,
      audit: 0,
      arco: 0,
      scheduled: 0,
      media: 0,
      attachmentMetadata: 0,
      filesDeleted: 0,
      filesHeld: 0,
      pending: 0,
      uncovered: [] as string[],
    };
    for (const [name, operation] of [
      ['ips', this.repository.purgeAcceptanceIps.bind(this.repository)],
      ['audit', this.repository.purgeAudit.bind(this.repository)],
      ['arco', this.repository.purgeArcoChallenges.bind(this.repository)],
      ['cases', this.repository.purgeClosedCases.bind(this.repository)],
      ['scheduled', this.repository.scheduleAttachments.bind(this.repository)],
      ['media', this.repository.sweepUnusedMedia.bind(this.repository)],
    ] as const) {
      for (let pass = 0; pass < 20; pass++) {
        if (signal?.aborted) {
          result.partial = true;
          break;
        }
        try {
          const count = await this.runner.run(
            {
              tipo: 'MANTENIMIENTO',
              requestId: randomUUID(),
              motivo: 'Retención integral por categoría.',
            },
            (tx) => operation(tx, clock(), limit),
          );
          result[name] += count;
          if (count < limit) break;
          if (pass === 19) result.partial = true;
        } catch {
          result.failures.push('RETENTION_' + name.toUpperCase() + '_FAILED');
          result.partial = true;
          break;
        }
      }
    }
    if (this.files) {
      const files = await this.files.cycle(limit, clock, signal);
      result.filesDeleted = files.deleted + files.alreadyAbsent;
      result.filesHeld = files.held;
      result.partial ||= files.partial;
      result.failures.push(...files.failures);
      try {
        result.attachmentMetadata = await this.runner.run(
          {
            tipo: 'MANTENIMIENTO',
            requestId: randomUUID(),
            motivo: 'Retirar metadatos de adjuntos borrados.',
          },
          (tx) => this.repository.cleanupAttachments(tx, clock(), limit),
        );
        if (result.attachmentMetadata >= limit) result.partial = true;
      } catch {
        result.failures.push('RETENTION_ATTACHMENT_METADATA_FAILED');
        result.partial = true;
      }
    } else result.uncovered.push('ADJUNTOS');
    if (this.controls) {
      try {
        const controls = await this.controls.cycle();
        result.pending += controls.pending;
        result.failures.push(...controls.failures);
      } catch {
        result.failures.push('RETENTION_CONTROLS_FAILED');
        result.partial = true;
      }
    } else result.uncovered.push('CONTROLES_ELIMINACION');
    try {
      result.pending += await this.runner.read((tx) =>
        this.repository.pending(tx, clock()),
      );
      result.partial ||=
        result.pending > 0 ||
        result.uncovered.length > 0 ||
        result.filesHeld > 0;
      const failure = result.failures[0];
      await this.runner.run(
        {
          tipo: 'MANTENIMIENTO',
          requestId: randomUUID(),
          motivo: 'Resultado integral de retención.',
        },
        (tx) =>
          this.status.record(
            tx,
            'DEPURACION',
            {
              estado: failure
                ? 'ERROR'
                : result.partial ||
                    result.pending ||
                    result.sessionsBlocked ||
                    result.skipped ||
                    result.uncovered.length
                  ? 'PENDIENTE'
                  : 'OK',
              pendientes:
                result.pending + result.sessionsBlocked + result.skipped,
              codigoError: failure ?? null,
            },
            clock(),
          ),
      );
    } catch {
      result.failures.push('RETENTION_STATUS_FAILED');
      result.partial = true;
    }
    return result;
  }
}
