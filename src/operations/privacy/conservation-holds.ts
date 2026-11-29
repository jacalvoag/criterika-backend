import { randomUUID } from 'node:crypto';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { VerifiedAdmin } from '../../modules/security/admin-session-verifier.js';
import {
  authorizePrivacyAdministrator,
  PrivacyOperationError,
} from './admin-authorization.js';

export const HOLD_CATEGORIES = [
  'CUENTA',
  'ACEPTACIONES_IP',
  'AUDITORIA',
  'ADJUNTOS',
  'SOLICITUD',
] as const;
export type HoldCategory = (typeof HOLD_CATEGORIES)[number];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function requireUuid(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !uuid.test(value))
    throw new PrivacyOperationError('INVALID_REQUEST');
}
export function requireReason(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.trim().length < 10 ||
    Array.from(value).length > 500 ||
    value.includes('\0')
  )
    throw new PrivacyOperationError('INVALID_REQUEST');
}
export class ConservationHolds {
  constructor(private readonly runner: TransactionRunner) {}
  async apply(
    admin: VerifiedAdmin,
    input: {
      category: HoldCategory;
      resourceId: string;
      reason: string;
      expiresAt: Date;
    },
    clock = () => new Date(),
  ) {
    requireUuid(input.resourceId);
    requireReason(input.reason);
    if (
      !HOLD_CATEGORIES.includes(input.category) ||
      !Number.isFinite(+input.expiresAt)
    )
      throw new PrivacyOperationError('INVALID_REQUEST');
    return this.runner.run(
      {
        tipo: 'ADMINISTRADOR',
        actorId: admin.accountId,
        requestId: randomUUID(),
        motivo: 'Aplicar conservación excepcional justificada.',
      },
      async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0))",
        );
        const at = await authorizePrivacyAdministrator(tx, admin, clock);
        if (+input.expiresAt <= +at || +input.expiresAt > +at + 180 * 86400000)
          throw new PrivacyOperationError('HOLD_EXPIRY_INVALID');
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO control_sql.bloqueos_conservacion(categoria,recurso_id,fundamento,administrador_id,creada_en,vence_en)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [
            input.category,
            input.resourceId,
            input.reason,
            admin.accountId,
            at,
            input.expiresAt,
          ],
        );
        return rows[0]!;
      },
    );
  }
  async lift(
    admin: VerifiedAdmin,
    id: string,
    reason: string,
    clock = () => new Date(),
  ) {
    requireUuid(id);
    requireReason(reason);
    return this.runner.run(
      {
        tipo: 'ADMINISTRADOR',
        actorId: admin.accountId,
        requestId: randomUUID(),
        motivo: 'Levantar conservación excepcional justificada.',
      },
      async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0))",
        );
        const at = await authorizePrivacyAdministrator(tx, admin, clock);
        const { rowCount } = await tx.query(
          'UPDATE control_sql.bloqueos_conservacion SET levantado_en=$2,levantado_por=$3,motivo_levantamiento=$4 WHERE id=$1 AND levantado_en IS NULL',
          [id, at, admin.accountId, reason],
        );
        return { lifted: rowCount === 1 };
      },
    );
  }
}
