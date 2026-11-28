import { randomUUID } from 'node:crypto';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { PublicRegistrationIdempotency } from '../../database/public-registration-idempotency.js';
import { RegistrationMailWorker } from './registration-mail-worker.js';
import { SecurityMailWorker } from './security-mail-worker.js';

/** One bounded cycle. Cleanup does not depend on a working SMTP provider. */
export class RegistrationOperationsService {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly idempotency: PublicRegistrationIdempotency,
    private readonly worker: RegistrationMailWorker,
    private readonly securityWorker: Pick<SecurityMailWorker, 'drain'>,
  ) {}
  async cycle(limit: number, signal?: AbortSignal) {
    const responsesPruned = await this.runner.run(
      { tipo: 'SISTEMA', requestId: randomUUID() },
      (tx) => this.idempotency.pruneExpiredResponses(tx, new Date(), limit),
    );
    // A failing channel must not stop the other one; the first failure is raised afterwards.
    const empty = { sent: 0, failed: 0, skipped: 0 };
    let failure: unknown;
    const attempt = async (worker: Pick<RegistrationMailWorker, 'drain'>) => {
      try {
        return await worker.drain(limit, () => new Date(), signal);
      } catch (error) {
        failure ??= error;
        return empty;
      }
    };
    const registration = await attempt(this.worker);
    const security = await attempt(this.securityWorker);
    if (failure !== undefined) throw failure;
    const delivery = {
      sent: registration.sent + security.sent,
      failed: registration.failed + security.failed,
      skipped: registration.skipped + security.skipped,
    };
    return {
      status: delivery.failed ? 'error' : 'ok',
      ...delivery,
      responsesPruned,
    };
  }
}
