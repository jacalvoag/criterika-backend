import type { PoolClient } from 'pg';
import {
  AdministrativeReadForbiddenError,
  requireAdministrativeRead,
} from '../../database/administrative-read.js';
import type { TransactionContext } from '../../database/transaction-runner.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { SessionIdentity } from '../security/repositories/session-access.repository.js';
import { AuditCursorProtection } from './audit-cursor.js';
import { parseAuditQuery } from './audit-query.js';
import type {
  AuditEventRecord,
  AuditFilters,
  AuditPosition,
} from './repositories/audit-read.repository.js';

/** AuditEvent of the contract: exactly these fields, nothing else from the row. */
export type AuditEventView = AuditEventRecord;
export interface AuditEventsPage {
  items: AuditEventView[];
  nextCursor: string | null;
}

export type ListAuditResult =
  | { kind: 'page'; page: AuditEventsPage }
  | {
      kind: 'rejected';
      code: 'INVALID_CURSOR' | 'VALIDATION_FAILED' | 'AUTHENTICATION_REQUIRED';
    };
export type GetAuditResult =
  | { kind: 'event'; event: AuditEventView }
  | {
      kind: 'rejected';
      code: 'RESOURCE_NOT_FOUND' | 'AUTHENTICATION_REQUIRED';
    };

export function projectAuditEvent(record: AuditEventRecord): AuditEventView {
  return {
    id: record.id,
    administradorId: record.administradorId,
    actorTipo: record.actorTipo,
    accion: record.accion,
    recursoTipo: record.recursoTipo,
    recursoId: record.recursoId,
    ocurridoEn: record.ocurridoEn,
    motivo: record.motivo,
    cambios: record.cambios.map((change) => ({
      campo: change.campo,
      anterior: change.anterior,
      posterior: change.posterior,
    })),
    requestId: record.requestId,
    resultado: record.resultado,
    expiraEn: record.expiraEn,
  };
}

export interface AuditQueryDependencies {
  runner: {
    run<T>(
      context: TransactionContext,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };
  sessions: {
    findActive(
      tx: PoolClient,
      accountId: string,
      sessionId: string,
      role: SessionIdentity['rol'],
      at: Date,
    ): Promise<SessionIdentity | null>;
  };
  audit: {
    list(
      tx: PoolClient,
      filters: AuditFilters,
      limit: number,
      after?: AuditPosition,
    ): Promise<{
      items: AuditEventRecord[];
      nextPosition: AuditPosition | null;
    }>;
    get(tx: PoolClient, id: string): Promise<AuditEventRecord | null>;
  };
  cursors: AuditCursorProtection;
  clock?: () => Date;
}

/**
 * Read-only administrative query of the audit trail. The identity from the
 * guard is only a starting point: inside the administrative transaction the
 * account is locked FOR SHARE (waiting for a concurrent revocation or change),
 * and only then is the requesting session checked again with a new instant.
 * Nothing is written and no audit event is produced by reading.
 */
export class AuditQueryService {
  constructor(private readonly d: AuditQueryDependencies) {}

  private async authorized(tx: PoolClient, admin: VerifiedAdmin) {
    try {
      await requireAdministrativeRead(tx);
    } catch (error) {
      if (error instanceof AdministrativeReadForbiddenError) return false;
      throw error;
    }
    const at = (this.d.clock ?? (() => new Date()))();
    return (
      (await this.d.sessions.findActive(
        tx,
        admin.accountId,
        admin.sessionId,
        'ADMINISTRADOR',
        at,
      )) !== null
    );
  }

  async list(
    admin: VerifiedAdmin,
    query: Record<string, unknown>,
    requestId: string,
  ): Promise<ListAuditResult> {
    const parsed = parseAuditQuery(query);
    if (!parsed.ok)
      return { kind: 'rejected', code: parsed.reason as 'VALIDATION_FAILED' };
    const { filters, limit, cursor } = parsed.value;
    const binding = { accountId: admin.accountId, filters };
    let after: AuditPosition | undefined;
    if (cursor !== undefined) {
      const decoded = this.d.cursors.decode(cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = decoded.position;
    }
    return this.d.runner.run(
      { tipo: 'ADMINISTRADOR', actorId: admin.accountId, requestId },
      async (tx): Promise<ListAuditResult> => {
        if (!(await this.authorized(tx, admin)))
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        const page = await this.d.audit.list(tx, filters, limit, after);
        return {
          kind: 'page',
          page: {
            items: page.items.map(projectAuditEvent),
            nextCursor: page.nextPosition
              ? this.d.cursors.encode(page.nextPosition, binding)
              : null,
          },
        };
      },
    );
  }

  async get(
    admin: VerifiedAdmin,
    auditEventId: string,
    requestId: string,
  ): Promise<GetAuditResult> {
    return this.d.runner.run(
      { tipo: 'ADMINISTRADOR', actorId: admin.accountId, requestId },
      async (tx): Promise<GetAuditResult> => {
        if (!(await this.authorized(tx, admin)))
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        const record = await this.d.audit.get(tx, auditEventId);
        return record
          ? { kind: 'event', event: projectAuditEvent(record) }
          : { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
      },
    );
  }
}
