import type { PoolClient } from 'pg';
import { PrivacyOperationError } from './admin-authorization.js';
/** Every exception that protects evidence must also protect account erasure. */
export async function assertErasureAllowed(
  tx: PoolClient,
  id: string,
  at: Date,
) {
  const { rowCount } = await tx.query(
    `SELECT 1 WHERE control_sql.retencion_bloqueada('CUENTA',$1,$1,$2)
 OR EXISTS(SELECT 1 FROM criterika.aceptaciones_legales a WHERE a.cuenta_id=$1 AND control_sql.retencion_bloqueada('ACEPTACIONES_IP',a.id,$1,$2))
 OR EXISTS(SELECT 1 FROM criterika.eventos_auditoria e JOIN criterika.auditoria_sujetos s ON s.evento_id=e.id WHERE s.cuenta_id=$1 AND control_sql.retencion_bloqueada('AUDITORIA',e.id,$1,$2))
 OR EXISTS(SELECT 1 FROM criterika.archivos a WHERE (a.propietario_cuenta_id=$1 OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE ap.archivo_id=a.id AND s.titular_cuenta_id=$1)) AND control_sql.retencion_bloqueada('ADJUNTOS',a.id,$1,$2))
 OR EXISTS(SELECT 1 FROM criterika.solicitudes_privacidad s WHERE s.titular_cuenta_id=$1 AND (control_sql.retencion_bloqueada('SOLICITUD',s.id,$1,$2) OR EXISTS(SELECT 1 FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id AND r.bloqueo_hasta>$2)))`,
    [id, at],
  );
  if (rowCount) throw new PrivacyOperationError('ERASURE_HELD');
  const shared = await tx.query(
    `SELECT 1 FROM criterika.archivos a WHERE
 (a.propietario_cuenta_id=$1 OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE ap.archivo_id=a.id AND s.titular_cuenta_id=$1))
 AND ((a.propietario_cuenta_id IS NOT NULL AND a.propietario_cuenta_id<>$1) OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE ap.archivo_id=a.id AND s.titular_cuenta_id IS DISTINCT FROM $1)) LIMIT 1`,
    [id],
  );
  if (shared.rowCount) throw new PrivacyOperationError('SHARED_PRIVATE_FILE');
}
