import {
  collectAccountScope,
  deleteSelectedScope,
} from '../../../operations/privacy/account-erasure.js';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

import { retentionGate } from '../../../database/retention-gate.js';
export { retentionGate } from '../../../database/retention-gate.js';
const MEDIA_USES = `('CARTA_BASE','EVOLUCION','ILUSTRACION_UNIDAD')`;
/**
 * Unused content media, and avatar reservations never confirmed. An avatar
 * is only `REGISTRADO` while its upload runs; a confirmed one is `ACTIVO`
 * and a replaced one is already `PENDIENTE_BORRADO`, so only the stale
 * reservation is added here.
 */
const STALE_MEDIA = `((a.uso IN ${MEDIA_USES}
    AND ((a.estado='REGISTRADO' AND a.creado_en<=$1::timestamptz-interval '1 hour')
      OR (a.estado='ACTIVO' AND a.creado_en<=$1::timestamptz-interval '24 hours')))
  OR (a.uso='AVATAR' AND a.estado='REGISTRADO' AND a.creado_en<=$1::timestamptz-interval '1 hour'))`;
function input(at: Date, limit: number) {
  if (
    !Number.isFinite(+at) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500
  )
    throw new PersistenceInvariantError();
}
export class PostgresIntegralRetentionRepository {
  async purgeAcceptanceIps(
    tx: PoolClient,
    at: Date,
    limit: number,
  ): Promise<number> {
    input(at, limit);
    await retentionGate(tx);
    const { rowCount } = await tx.query(
      `WITH due AS (
      SELECT id FROM criterika.aceptaciones_legales a WHERE a.ip IS NOT NULL
       AND a.aceptada_en<=$1::timestamptz-interval '30 days'
       AND NOT control_sql.retencion_bloqueada('ACEPTACIONES_IP',a.id,a.cuenta_id,$1)
       ORDER BY a.aceptada_en,a.id LIMIT $2 FOR UPDATE SKIP LOCKED)
      UPDATE criterika.aceptaciones_legales a SET ip=NULL FROM due WHERE a.id=due.id`,
      [at, limit],
    );
    return rowCount ?? 0;
  }
  async purgeAudit(tx: PoolClient, at: Date, limit: number): Promise<number> {
    input(at, limit);
    await retentionGate(tx);
    const { rowCount } = await tx.query(
      `WITH due AS (
      SELECT id FROM criterika.eventos_auditoria e WHERE e.expira_en<=$1
       AND NOT control_sql.retencion_bloqueada('AUDITORIA',e.id,e.administrador_id,$1)
       AND NOT EXISTS(SELECT 1 FROM criterika.auditoria_sujetos s WHERE s.evento_id=e.id
         AND control_sql.retencion_bloqueada('AUDITORIA',e.id,s.cuenta_id,$1))
       ORDER BY expira_en,id LIMIT $2 FOR UPDATE SKIP LOCKED)
      DELETE FROM criterika.eventos_auditoria e USING due WHERE e.id=due.id`,
      [at, limit],
    );
    return rowCount ?? 0;
  }
  async purgeArcoChallenges(
    tx: PoolClient,
    at: Date,
    limit: number,
  ): Promise<number> {
    input(at, limit);
    await retentionGate(tx);
    const { rowCount } = await tx.query(
      `WITH due AS (
      SELECT d.id FROM criterika.desafios_verificacion d
       WHERE finalidad IN ('ENTRADA_ARCO','RECTIFICACION_CORREO')
       AND LEAST(usado_en,expira_en)<=$1::timestamptz-interval '1 hour'
       AND NOT EXISTS(SELECT 1 FROM criterika.desafios_verificacion child WHERE child.desafio_padre_id=d.id)
       AND NOT control_sql.retencion_bloqueada('SOLICITUD',d.solicitud_privacidad_id,d.cuenta_id,$1)
       ORDER BY expira_en,id LIMIT $2 FOR UPDATE SKIP LOCKED)
      DELETE FROM criterika.desafios_verificacion d USING due WHERE d.id=due.id`,
      [at, limit],
    );
    return rowCount ?? 0;
  }
  async scheduleAttachments(
    tx: PoolClient,
    at: Date,
    limit: number,
  ): Promise<number> {
    input(at, limit);
    await retentionGate(tx);
    const { rowCount } = await tx.query(
      `WITH refs AS (
      SELECT ap.archivo_id,
       LEAST(ap.expira_en, CASE WHEN s.estado='COMPLETADA' THEN COALESCE(e.completada_en,s.notificada_resolucion_en)+interval '30 days' END)<=$1
       AND NOT control_sql.retencion_bloqueada('SOLICITUD',s.id,s.titular_cuenta_id,$1)
       AND NOT EXISTS(SELECT 1 FROM criterika.resoluciones_privacidad rp WHERE rp.solicitud_id=s.id AND rp.bloqueo_hasta>$1) AS eligible
      FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
      LEFT JOIN LATERAL(SELECT max(completada_en) AS completada_en FROM criterika.ejecuciones_privacidad ep WHERE ep.solicitud_id=s.id) e ON true
     ), due AS (
      SELECT a.id FROM criterika.archivos a WHERE a.uso='EVIDENCIA_PRIVACIDAD' AND a.estado IN ('ACTIVO','REGISTRADO')
       AND EXISTS(SELECT 1 FROM refs WHERE archivo_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM refs WHERE archivo_id=a.id AND eligible IS NOT TRUE)
       AND NOT control_sql.retencion_bloqueada('ADJUNTOS',a.id,a.propietario_cuenta_id,$1)
       ORDER BY a.id LIMIT $2 FOR UPDATE SKIP LOCKED)
      UPDATE criterika.archivos a SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$1 FROM due WHERE a.id=due.id`,
      [at, limit],
    );
    return rowCount ?? 0;
  }
  /**
   * Content media nobody uses: files never confirmed (`REGISTRADO` for at
   * least an hour: an upload that crashed or lost its answer) and active files
   * with no reference after 24 hours. Avatar reservations never confirmed are
   * swept the same way. Only the state changes; the binary is removed by the
   * file deletion phase.
   *
   * The candidates are locked first and the references checked again in a
   * second statement, so a card that validated the file with FOR SHARE is
   * either skipped (lock held) or already visible (committed). An upload
   * holds its reservation with FOR UPDATE while it writes, so SKIP LOCKED
   * leaves it alone; once retired here, that upload finds no reservation and
   * never writes.
   */
  async sweepUnusedMedia(
    tx: PoolClient,
    at: Date,
    limit: number,
  ): Promise<number> {
    input(at, limit);
    await retentionGate(tx);
    const { rows } = await tx.query<{ id: string }>(
      `SELECT a.id FROM criterika.archivos a
       WHERE ${STALE_MEDIA}
       AND NOT EXISTS(SELECT 1 FROM criterika.cartas c WHERE c.imagen_base_borrador_id=a.id OR c.imagen_base_publicada_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.etapas_carta e WHERE e.imagen_borrador_id=a.id OR e.imagen_publicada_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.cuentas q WHERE q.avatar_archivo_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad p WHERE p.archivo_id=a.id)
       AND NOT control_sql.retencion_bloqueada('ADJUNTOS',a.id,a.propietario_cuenta_id,$1)
       ORDER BY a.creado_en,a.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [at, limit],
    );
    if (!rows.length) return 0;
    const { rowCount } = await tx.query(
      `UPDATE criterika.archivos a SET estado='PENDIENTE_BORRADO',eliminar_despues_de=$2
       WHERE a.id=ANY($1::uuid[]) AND a.estado IN ('REGISTRADO','ACTIVO')
       AND NOT EXISTS(SELECT 1 FROM criterika.cartas c WHERE c.imagen_base_borrador_id=a.id OR c.imagen_base_publicada_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.etapas_carta e WHERE e.imagen_borrador_id=a.id OR e.imagen_publicada_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.cuentas q WHERE q.avatar_archivo_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad p WHERE p.archivo_id=a.id)`,
      [rows.map((row) => row.id), at],
    );
    return rowCount ?? 0;
  }
  async cleanupAttachments(
    tx: PoolClient,
    at: Date,
    limit: number,
  ): Promise<number> {
    input(at, limit);
    await retentionGate(tx);
    const { rows } = await tx.query<{ id: string }>(
      `SELECT a.id FROM criterika.archivos a
      WHERE a.uso='EVIDENCIA_PRIVACIDAD' AND a.estado='BORRADO'
      AND NOT control_sql.retencion_bloqueada('ADJUNTOS',a.id,a.propietario_cuenta_id,$1)
      AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
       WHERE ap.archivo_id=a.id AND control_sql.retencion_bloqueada('SOLICITUD',s.id,s.titular_cuenta_id,$1))
      ORDER BY a.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [at, limit],
    );
    const ids = rows.map((row) => row.id);
    if (!ids.length) return 0;
    await tx.query(
      'DELETE FROM criterika.verificacion_adjuntos WHERE archivo_id=ANY($1::uuid[])',
      [ids],
    );
    await tx.query(
      'DELETE FROM criterika.adjuntos_privacidad WHERE archivo_id=ANY($1::uuid[])',
      [ids],
    );
    await tx.query('DELETE FROM criterika.archivos WHERE id=ANY($1::uuid[])', [
      ids,
    ]);
    return ids.length;
  }
  async purgeClosedCases(tx: PoolClient, at: Date, limit: number) {
    input(at, limit);
    await retentionGate(tx);
    const { rows } = await tx.query<{ id: string }>(
      `SELECT s.id FROM criterika.solicitudes_privacidad s WHERE estado='COMPLETADA' AND expira_informacion_personal_en<=$1
     AND NOT control_sql.retencion_bloqueada('SOLICITUD',s.id,s.titular_cuenta_id,$1)
     AND NOT EXISTS(SELECT 1 FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id AND r.bloqueo_hasta>$1)
     AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap WHERE ap.solicitud_id=s.id)
     ORDER BY expira_informacion_personal_en,id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [at, limit],
    );
    for (const row of rows)
      await deleteSelectedScope(
        tx,
        await collectAccountScope(tx, row.id, 'solicitudes_privacidad'),
      );
    return rows.length;
  }
  async pending(tx: PoolClient, at: Date) {
    const { rows } = await tx.query<{ total: string }>(
      `SELECT (
      (SELECT count(*) FROM criterika.aceptaciones_legales WHERE ip IS NOT NULL AND aceptada_en<=$1::timestamptz-interval '30 days')+
      (SELECT count(*) FROM criterika.eventos_auditoria WHERE expira_en<=$1)+
      (SELECT count(*) FROM criterika.solicitudes_privacidad WHERE estado='COMPLETADA' AND expira_informacion_personal_en<=$1)+
      (SELECT count(*) FROM criterika.desafios_verificacion WHERE finalidad IN ('ENTRADA_ARCO','RECTIFICACION_CORREO') AND LEAST(usado_en,expira_en)<=$1::timestamptz-interval '1 hour')+
      (SELECT count(*) FROM criterika.archivos WHERE uso='EVIDENCIA_PRIVACIDAD' AND estado IN ('PENDIENTE_BORRADO','BORRADO'))+
      (SELECT count(*) FROM criterika.archivos WHERE uso IN ${MEDIA_USES} AND estado='PENDIENTE_BORRADO')+
      (SELECT count(*) FROM criterika.archivos a WHERE ${STALE_MEDIA}
        AND NOT EXISTS(SELECT 1 FROM criterika.cartas c WHERE c.imagen_base_borrador_id=a.id OR c.imagen_base_publicada_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.etapas_carta e WHERE e.imagen_borrador_id=a.id OR e.imagen_publicada_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.cuentas q WHERE q.avatar_archivo_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad p WHERE p.archivo_id=a.id))+
      (SELECT count(DISTINCT a.id) FROM criterika.archivos a JOIN criterika.adjuntos_privacidad ap ON ap.archivo_id=a.id JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id
       LEFT JOIN LATERAL(SELECT max(completada_en) AS completada_en FROM criterika.ejecuciones_privacidad ep WHERE ep.solicitud_id=s.id) e ON true
       WHERE a.uso='EVIDENCIA_PRIVACIDAD' AND a.estado IN ('ACTIVO','REGISTRADO')
        AND LEAST(ap.expira_en,CASE WHEN s.estado='COMPLETADA' THEN COALESCE(e.completada_en,s.notificada_resolucion_en)+interval '30 days' END)<=$1))::text AS total`,
      [at],
    );
    return Number(rows[0]?.total ?? 0);
  }
}
