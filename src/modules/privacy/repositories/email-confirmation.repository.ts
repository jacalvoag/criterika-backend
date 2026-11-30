import { timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { completeCase } from '../../../operations/privacy/privacy-cases.js';

export type ConfirmResult =
  | { kind: 'CONFIRMED' }
  | { kind: 'INVALID' }
  | { kind: 'EXPIRED' }
  | { kind: 'EMAIL_TAKEN' };

const CONFIRMATION = `clase='CONFIRMACION_CORREO' AND finalidad='RECTIFICACION_CORREO'`;

/**
 * Applies an approved email rectification once the new address presents its
 * token. Locks in the order the operator execution uses (case, account,
 * confirmation) and decides with an instant read after them. Only the email
 * changes; the account, its other fields and the case come from the stored
 * confirmation, never from the request.
 */
export class PostgresEmailConfirmationRepository {
  async confirm(
    tx: PoolClient,
    input: { challengeId: string; expected: Buffer },
    clock: () => Date,
  ): Promise<ConfirmResult> {
    const { rows: found } = await tx.query<{
      cuenta_id: string;
      solicitud_privacidad_id: string;
    }>(
      `SELECT cuenta_id,solicitud_privacidad_id FROM criterika.desafios_verificacion
       WHERE id=$1 AND ${CONFIRMATION} AND cuenta_id IS NOT NULL AND solicitud_privacidad_id IS NOT NULL`,
      [input.challengeId],
    );
    if (!found[0]) return { kind: 'INVALID' };
    const { cuenta_id: accountId, solicitud_privacidad_id: caseId } = found[0];
    const { rows: cases } = await tx.query<{ estado: string }>(
      'SELECT estado FROM criterika.solicitudes_privacidad WHERE id=$1 AND titular_cuenta_id=$2 FOR UPDATE',
      [caseId, accountId],
    );
    const { rowCount: account } = await tx.query(
      "SELECT 1 FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR' FOR UPDATE",
      [accountId],
    );
    const { rows } = await tx.query<{
      hash: Buffer;
      correo_destino: string;
      expira_en: Date;
      usado_en: Date | null;
    }>(
      `SELECT verificador_hash AS hash,correo_destino,expira_en,usado_en
       FROM criterika.desafios_verificacion WHERE id=$1 AND ${CONFIRMATION} FOR UPDATE`,
      [input.challengeId],
    );
    const at = clock();
    const row = rows[0];
    if (
      !row ||
      !account ||
      cases[0]?.estado !== 'EN_EJECUCION' ||
      row.usado_en !== null ||
      row.hash.length !== input.expected.length ||
      !timingSafeEqual(row.hash, input.expected)
    )
      return { kind: 'INVALID' };
    if (row.expira_en.getTime() <= at.getTime()) return { kind: 'EXPIRED' };
    const { rowCount: taken } = await tx.query(
      'SELECT 1 FROM criterika.cuentas WHERE correo_normalizado=$1 AND id<>$2',
      [row.correo_destino, accountId],
    );
    if (taken) return { kind: 'EMAIL_TAKEN' };
    await tx.query('SAVEPOINT correo_rectificado');
    try {
      await tx.query(
        `UPDATE criterika.cuentas SET correo_normalizado=$2,correo_presentacion=$2,
         correo_confirmado_en=$3,version=version+1 WHERE id=$1 AND rol='JUGADOR'`,
        [accountId, row.correo_destino, at],
      );
    } catch (error) {
      // A registration that took the address meanwhile wins.
      if ((error as { code?: string }).code !== '23505') throw error;
      await tx.query('ROLLBACK TO SAVEPOINT correo_rectificado');
      return { kind: 'EMAIL_TAKEN' };
    }
    await tx.query(
      `UPDATE criterika.sesiones SET revocada_en=$2,identidad_confirmada_en=NULL
       WHERE cuenta_id=$1 AND revocada_en IS NULL`,
      [accountId, at],
    );
    // Codes sent to the previous address stop working.
    await tx.query(
      `UPDATE criterika.desafios_verificacion SET usado_en=COALESCE(usado_en,$2),mensaje_envio_cifrado=NULL
       WHERE cuenta_id=$1 AND (finalidad='RECUPERACION' OR id=$3)`,
      [accountId, at, input.challengeId],
    );
    // The generic audit trigger ignores SISTEMA writes, so the case keeps the
    // evidence: system actor, and the resolution whose audit names the admin.
    await tx.query(
      `INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado,creada_en)
       SELECT $1,'SISTEMA','Correo de la cuenta rectificado por el sistema tras confirmarlo el nuevo correo, conforme a la resolución '||r.id||'.',$2
       FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=$1`,
      [caseId, at],
    );
    await completeCase(tx, caseId, at);
    return { kind: 'CONFIRMED' };
  }
}
