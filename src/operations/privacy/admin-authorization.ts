import type { PoolClient } from 'pg';
import type { VerifiedAdmin } from '../../modules/security/admin-session-verifier.js';

export class PrivacyOperationError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
/** Revalidate after locks, in the same connection used to write. JWT was checked at the boundary. */
export async function authorizePrivacyAdministrator(
  tx: PoolClient,
  admin: VerifiedAdmin,
  clock = () => new Date(),
) {
  if (!admin.permissions.includes('ADMIN_PRIVACY'))
    throw new PrivacyOperationError('OPERATION_FORBIDDEN');
  await tx.query('SELECT id FROM criterika.cuentas WHERE id=$1 FOR SHARE', [
    admin.accountId,
  ]);
  await tx.query(
    'SELECT id FROM criterika.sesiones WHERE id=$1 AND cuenta_id=$2 FOR SHARE',
    [admin.sessionId, admin.accountId],
  );
  const at = clock();
  const { rows } = await tx.query(
    `SELECT 1 FROM criterika.sesiones s JOIN criterika.cuentas c ON c.id=s.cuenta_id
    WHERE c.id=$1 AND s.id=$2 AND c.rol='ADMINISTRADOR' AND c.situacion_operativa='HABILITADA'
     AND s.revocada_en IS NULL AND s.creada_en<=$3 AND s.expira_en>$3
     AND s.identidad_confirmada_en<=$3 AND s.identidad_confirmada_en>$3-interval '5 minutes'`,
    [admin.accountId, admin.sessionId, at],
  );
  if (rows.length !== 1)
    throw new PrivacyOperationError('RECENT_AUTHENTICATION_REQUIRED');
  await tx.query("SELECT set_config('criterika.hold_session',$1,true)", [
    admin.sessionId,
  ]);
  return at;
}
