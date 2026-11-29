import { assertErasureAllowed } from './erasure-policy.js';
import type { PoolClient } from 'pg';
import { PrivacyOperationError } from './admin-authorization.js';
import { retentionGate } from '../../database/retention-gate.js';
import { PostgresIdempotencyRetentionRepository } from '../../modules/system/repositories/idempotency-retention.repository.js';

const PROTECTED = new Set([
  'cuentas',
  'unidades',
  'niveles',
  'revisiones_nivel',
  'actividades_revision',
  'cartas',
  'etapas_carta',
  'terminos_diccionario',
  'versiones_documentos_legales',
  'finalidades',
  'documento_finalidades',
  'estados_tareas',
  'controles_eliminacion',
]);
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
interface ForeignKey {
  child: string;
  parent: string;
  childColumns: string[];
  parentColumns: string[];
}
/** An incoming-FK closure, never an outgoing join that could collect somebody else's data. */
export async function collectAccountScope(
  tx: PoolClient,
  accountId: string,
  seedTable: 'cuentas' | 'solicitudes_privacidad' = 'cuentas',
) {
  await tx.query(
    'CREATE TEMP TABLE IF NOT EXISTS privacy_scope(tab text NOT NULL,tid tid NOT NULL,PRIMARY KEY(tab,tid)) ON COMMIT DROP',
  );
  await tx.query('TRUNCATE pg_temp.privacy_scope');
  await tx.query(
    `INSERT INTO pg_temp.privacy_scope SELECT '${seedTable}',ctid FROM criterika.${seedTable} WHERE id=$1`,
    [accountId],
  );
  if (seedTable === 'cuentas')
    await tx.query(
      `INSERT INTO pg_temp.privacy_scope SELECT DISTINCT 'archivos',a.ctid FROM criterika.archivos a JOIN criterika.adjuntos_privacidad ap ON ap.archivo_id=a.id JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE s.titular_cuenta_id=$1 AND a.estado='BORRADO' ON CONFLICT DO NOTHING`,
      [accountId],
    );
  const { rows: fks } =
    await tx.query<ForeignKey>(`SELECT child.relname AS child,parent.relname AS parent,
 ARRAY(SELECT a.attname::text FROM unnest(f.conkey) WITH ORDINALITY k(n,i) JOIN pg_attribute a ON a.attrelid=f.conrelid AND a.attnum=k.n ORDER BY i) AS "childColumns",
 ARRAY(SELECT a.attname::text FROM unnest(f.confkey) WITH ORDINALITY k(n,i) JOIN pg_attribute a ON a.attrelid=f.confrelid AND a.attnum=k.n ORDER BY i) AS "parentColumns"
 FROM pg_constraint f JOIN pg_class child ON child.oid=f.conrelid JOIN pg_class parent ON parent.oid=f.confrelid
 WHERE f.contype='f' AND child.relnamespace='criterika'::regnamespace AND parent.relnamespace='criterika'::regnamespace ORDER BY child.relname,parent.relname`);
  for (let pass = 0; pass < 100; pass++) {
    let added = 0;
    for (const fk of fks) {
      if (fk.child === 'cuentas') continue; // avatar back-reference, cleared before hard deletion
      const join = fk.childColumns
        .map((c, i) => `c.${quote(c)}=p.${quote(fk.parentColumns[i]!)}`)
        .join(' AND ');
      const query = `SELECT c.ctid FROM criterika.${quote(fk.child)} c JOIN criterika.${quote(fk.parent)} p ON ${join} JOIN pg_temp.privacy_scope s ON s.tab=$1 AND s.tid=p.ctid`;
      if (PROTECTED.has(fk.child)) {
        if (
          (
            await tx.query(`SELECT 1 FROM (${query}) matched LIMIT 1`, [
              fk.parent,
            ])
          ).rowCount
        )
          throw new PrivacyOperationError('SHARED_RESOURCE_REFERENCE');
      } else
        added +=
          (
            await tx.query(
              `INSERT INTO pg_temp.privacy_scope SELECT $2,ctid FROM (${query}) matched ON CONFLICT DO NOTHING`,
              [fk.parent, fk.child],
            )
          ).rowCount ?? 0;
    }
    // Audit subject is the evidence relation; the actor is never exported or removed on that basis.
    if (seedTable === 'cuentas')
      added +=
        (
          await tx.query(
            `INSERT INTO pg_temp.privacy_scope SELECT 'eventos_auditoria',e.ctid FROM criterika.eventos_auditoria e JOIN criterika.auditoria_sujetos a ON a.evento_id=e.id WHERE a.cuenta_id=$1 AND NOT EXISTS(SELECT 1 FROM criterika.auditoria_sujetos other WHERE other.evento_id=e.id AND other.cuenta_id<>$1) ON CONFLICT DO NOTHING`,
            [accountId],
          )
        ).rowCount ?? 0;
    if (!added) return fks;
  }
  throw new PrivacyOperationError('ACCOUNT_SCOPE_LIMIT');
}
/** Caller owns a maintenance transaction; foreign keys and audit protection remain enabled. */
export async function eraseAccount(
  tx: PoolClient,
  accountId: string,
  at: Date,
) {
  await retentionGate(tx);
  const row = (
    await tx.query('SELECT rol FROM criterika.cuentas WHERE id=$1 FOR UPDATE', [
      accountId,
    ])
  ).rows[0];
  if (!row) return;
  await assertErasureAllowed(tx, accountId, at);
  if (row.rol !== 'JUGADOR')
    throw new PrivacyOperationError('ADMIN_ACCOUNT_NOT_ERASABLE');
  if (
    (
      await tx.query(
        `SELECT 1 WHERE control_sql.retencion_bloqueada('CUENTA',$1,$1,$2)
 OR EXISTS(SELECT 1 FROM criterika.archivos a WHERE a.propietario_cuenta_id=$1 AND (a.estado<>'BORRADO' OR control_sql.retencion_bloqueada('ADJUNTOS',a.id,$1,$2)))
 OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id JOIN criterika.archivos a ON a.id=ap.archivo_id WHERE s.titular_cuenta_id=$1 AND a.estado<>'BORRADO')
 OR EXISTS(SELECT 1 FROM criterika.solicitudes_privacidad s WHERE s.titular_cuenta_id=$1 AND (control_sql.retencion_bloqueada('SOLICITUD',s.id,$1,$2) OR EXISTS(SELECT 1 FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id AND r.bloqueo_hasta>$2)))`,
        [accountId, at],
      )
    ).rowCount
  )
    throw new PrivacyOperationError('ERASURE_HELD_OR_FILES_PENDING');
  await tx.query(
    'UPDATE criterika.cuentas SET avatar_archivo_id=NULL WHERE id=$1',
    [accountId],
  );
  await tx.query(
    `UPDATE criterika.eventos_auditoria e SET recurso_id=NULL WHERE EXISTS(SELECT 1 FROM criterika.auditoria_sujetos s WHERE s.evento_id=e.id AND s.cuenta_id=$1) AND EXISTS(SELECT 1 FROM criterika.auditoria_sujetos s WHERE s.evento_id=e.id AND s.cuenta_id<>$1)`,
    [accountId],
  );
  const fks = await collectAccountScope(tx, accountId);
  await deleteSelectedScope(tx, fks);
  await new PostgresIdempotencyRetentionRepository().deleteMarksOfAccount(
    tx,
    accountId,
  );
}
export async function deleteSelectedScope(tx: PoolClient, fks: ForeignKey[]) {
  const { rows } = await tx.query<{ tab: string }>(
    'SELECT DISTINCT tab FROM pg_temp.privacy_scope',
  );
  const remaining = new Set(rows.map((r) => r.tab));
  // Self references are deleted in one statement, so FK checks see the complete deletion.
  while (remaining.size) {
    const leaves = [...remaining].filter(
      (parent) =>
        !fks.some(
          (f) =>
            f.parent === parent &&
            f.child !== parent &&
            remaining.has(f.child) &&
            !(f.child === 'cuentas' && f.parent === 'archivos'),
        ),
    );
    if (!leaves.length)
      throw new PrivacyOperationError('ACCOUNT_DEPENDENCY_CYCLE');
    for (const table of leaves) {
      await tx.query(
        `DELETE FROM criterika.${quote(table)} t USING pg_temp.privacy_scope s WHERE s.tab=$1 AND t.ctid=s.tid`,
        [table],
      );
      remaining.delete(table);
    }
  }
}
