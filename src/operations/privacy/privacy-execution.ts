import type { PoolClient } from 'pg';
export async function beginCaseExecution(tx: PoolClient, id: string, at: Date) {
  await tx.query(
    `INSERT INTO criterika.ejecuciones_privacidad(resolucion_id,solicitud_id,estado,iniciada_en) SELECT r.id,r.solicitud_id,'EN_PROCESO',$2 FROM criterika.resoluciones_privacidad r WHERE solicitud_id=$1 AND resultado IN ('PROCEDENTE','PARCIAL') ON CONFLICT(resolucion_id) DO NOTHING`,
    [id, at],
  );
  const result = (
    await tx.query<{ id: string }>(
      'SELECT id FROM criterika.ejecuciones_privacidad WHERE solicitud_id=$1',
      [id],
    )
  ).rows[0];
  if (result)
    for (const type of [
      'DATOS_OPERATIVOS',
      'ARCHIVOS',
      'TERCEROS',
      'RESPALDOS',
      'BLOQUEO_JUSTIFICADO',
    ])
      await tx.query(
        "INSERT INTO criterika.pasos_ejecucion_privacidad(ejecucion_id,tipo,estado) VALUES($1,$2,'PENDIENTE') ON CONFLICT DO NOTHING",
        [result.id, type],
      );
  return result?.id;
}
export async function recordCaseStep(
  tx: PoolClient,
  caseId: string | null,
  type: string,
  at: Date,
  applies = true,
) {
  if (!caseId) return;
  await tx.query(
    `UPDATE criterika.pasos_ejecucion_privacidad p SET estado='COMPLETADO',completado_en=$3,evidencia_minima=jsonb_build_object('aplica',$4::boolean),codigo_error=NULL FROM criterika.ejecuciones_privacidad e WHERE p.ejecucion_id=e.id AND e.solicitud_id=$1 AND p.tipo=$2 AND p.estado<>'COMPLETADO'`,
    [caseId, type, at, applies],
  );
}
