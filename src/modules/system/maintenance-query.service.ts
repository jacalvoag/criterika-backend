import type { PoolClient } from 'pg';
import type { TransactionContext } from '../../database/transaction-runner.js';
import {
  administratorStillAuthorized,
  type ActiveSessionLookup,
} from '../security/admin-revalidation.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';

/** MaintenanceStatus of the contract, as projected by the SQL repository. */
export interface MaintenanceStatusView {
  tareas: readonly {
    nombre: string;
    ultimaEjecucionEn: string | null;
    ultimoExitoEn: string | null;
    estado: 'OK' | 'PENDIENTE' | 'ERROR';
    pendientes: number;
    codigoError: string | null;
  }[];
}
export type MaintenanceStatusResult =
  | { kind: 'status'; status: MaintenanceStatusView }
  | { kind: 'rejected'; code: 'AUTHENTICATION_REQUIRED' };

export interface MaintenanceQueryDependencies {
  runner: {
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  sessions: ActiveSessionLookup;
  maintenance: { get(tx: PoolClient): Promise<MaintenanceStatusView> };
  clock?: () => Date;
}

/**
 * Read-only status of the five maintenance tasks. It shows what is persisted;
 * it does not run, correct or infer anything about the tasks.
 */
export class MaintenanceQueryService {
  constructor(private readonly d: MaintenanceQueryDependencies) {}

  get(
    admin: VerifiedAdmin,
    requestId: string,
  ): Promise<MaintenanceStatusResult> {
    return this.d.runner.run(
      { tipo: 'ADMINISTRADOR', actorId: admin.accountId, requestId },
      async (tx): Promise<MaintenanceStatusResult> => {
        if (
          !(await administratorStillAuthorized(
            tx,
            admin,
            this.d.sessions,
            this.d.clock,
          ))
        )
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        return { kind: 'status', status: await this.d.maintenance.get(tx) };
      },
    );
  }
}
