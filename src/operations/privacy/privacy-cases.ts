import { beginCaseExecution } from './privacy-execution.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { VerifiedAdmin } from '../../modules/security/admin-session-verifier.js';
import { GameplayRepository } from '../../modules/gameplay/repositories/gameplay.repository.js';
import { retentionGate } from '../../modules/system/repositories/integral-retention.repository.js';
import {
  authorizePrivacyAdministrator,
  PrivacyOperationError,
} from './admin-authorization.js';
import { requireReason, requireUuid } from './conservation-holds.js';
import { assertErasureAllowed } from './deletion-work.js';
export type PrivacyKind =
  'ACCESO' | 'RECTIFICACION' | 'CANCELACION' | 'OPOSICION' | 'REVOCACION';
interface PrivacyCase {
  id: string;
  tipo: PrivacyKind;
  /** Null until identity verification links an externally received case. */
  titular_cuenta_id: string | null;
  identidad_verificada_en: Date | null;
  estado: string;
  rectificaciones_solicitadas: unknown;
}
/** Internal case management. Admission is deliberately separate from identity verification and resolution. */
export class PrivacyCases {
  constructor(private readonly runner: TransactionRunner) {}
  private admin<T>(
    admin: VerifiedAdmin,
    work: (tx: PoolClient, at: Date) => Promise<T>,
    clock = () => new Date(),
  ) {
    return this.runner.run(
      {
        ...admin.actor,
        requestId: randomUUID(),
        motivo: 'Tramitación autorizada de privacidad.',
      },
      async (tx) => {
        await retentionGate(tx);
        await tx.query("SELECT set_config('criterika.purga','false',true)");
        const at = await authorizePrivacyAdministrator(tx, admin, clock);
        const result = await work(tx, at);
        await authorizePrivacyAdministrator(tx, admin, clock);
        return result;
      },
    );
  }
  async receive(
    admin: VerifiedAdmin,
    input: {
      accountId: string;
      type: PrivacyKind;
      description: string;
      rectifications?: Record<string, string>;
      purposes?: string[];
    },
    clock = () => new Date(),
  ) {
    requireUuid(input.accountId);
    requireReason(input.description);
    if (
      ![
        'ACCESO',
        'RECTIFICACION',
        'CANCELACION',
        'OPOSICION',
        'REVOCACION',
      ].includes(input.type)
    )
      throw new PrivacyOperationError('INVALID_REQUEST');
    const changes = input.rectifications ?? {};
    for (const [field, value] of Object.entries(changes))
      if (
        !['nombre', 'apellidos', 'fecha_nacimiento'].includes(field) ||
        typeof value !== 'string' ||
        value.length > 200 ||
        !value.trim()
      )
        throw new PrivacyOperationError('INVALID_RECTIFICATION');
    return this.admin(
      admin,
      async (tx, at) => {
        const admitted = await admitPrivacyCase(
          tx,
          {
            accountId: input.accountId,
            type: input.type,
            scope: 'TODOS_MIS_DATOS',
            description: input.description,
            rectifications: Object.entries(changes).map(([campo, valor]) => ({
              campo,
              valor,
            })),
            purposes: input.purposes ?? [],
          },
          at,
        );
        if (!admitted) throw new PrivacyOperationError('ACCOUNT_NOT_FOUND');
        return admitted;
      },
      clock,
    );
  }
  /**
   * A case received by the external channel has no holder yet: the operator
   * names the holder account (`holderAccountId`) when attesting identity or
   * representation. A verified mailbox alone never links an account.
   */
  async verifyIdentity(
    admin: VerifiedAdmin,
    id: string,
    reason: string,
    clock = () => new Date(),
    holderAccountId?: string,
  ) {
    requireUuid(id);
    requireReason(reason);
    if (holderAccountId !== undefined) requireUuid(holderAccountId);
    return this.admin(
      admin,
      async (tx, at) => {
        const request = await lockCase(tx, id);
        if (
          request.estado !== 'RECIBIDA' &&
          request.estado !== 'VERIFICANDO_IDENTIDAD'
        )
          throw new PrivacyOperationError('CASE_STATE_CONFLICT');
        if (!request.titular_cuenta_id) {
          if (!holderAccountId)
            throw new PrivacyOperationError('HOLDER_REQUIRED');
          const { rowCount } = await tx.query(
            "SELECT 1 FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR' FOR UPDATE",
            [holderAccountId],
          );
          if (!rowCount) throw new PrivacyOperationError('ACCOUNT_NOT_FOUND');
          await tx.query(
            'UPDATE criterika.solicitudes_privacidad SET titular_cuenta_id=$2 WHERE id=$1',
            [id, holderAccountId],
          );
        } else if (
          holderAccountId &&
          holderAccountId !== request.titular_cuenta_id
        )
          throw new PrivacyOperationError('CASE_STATE_CONFLICT');
        // Operator attests a proportional verification; a mailbox/UUID alone never sets this field.
        await tx.query(
          "INSERT INTO criterika.verificaciones_identidad_privacidad(solicitud_id,resultado,motivo_privado,evaluada_en) VALUES($1,'VERIFICADA',$2,$3)",
          [id, reason, at],
        );
        await tx.query(
          "UPDATE criterika.solicitudes_privacidad SET estado='EN_REVISION',identidad_verificada_en=$2,version=version+1 WHERE id=$1",
          [id, at],
        );
        return { verified: true };
      },
      clock,
    );
  }
  async resolve(
    admin: VerifiedAdmin,
    id: string,
    reason: string,
    approve: boolean,
    clock = () => new Date(),
  ) {
    requireUuid(id);
    requireReason(reason);
    return this.admin(
      admin,
      async (tx, at) => {
        const request = await lockCase(tx, id);
        if (
          request.estado !== 'EN_REVISION' ||
          !request.identidad_verificada_en
        )
          throw new PrivacyOperationError('IDENTITY_VERIFICATION_REQUIRED');
        const resolution = randomUUID();
        await tx.query(
          `INSERT INTO criterika.resoluciones_privacidad(id,solicitud_id,resultado,motivo_privado,fundamento,rectificaciones_aprobadas,resuelta_en) VALUES($1,$2,$3,$4,$4,$5,$6)`,
          [
            resolution,
            id,
            approve ? 'PROCEDENTE' : 'IMPROCEDENTE',
            reason,
            JSON.stringify(approve ? request.rectificaciones_solicitadas : []),
            at,
          ],
        );
        if (approve)
          await tx.query(
            'INSERT INTO criterika.resolucion_finalidades SELECT $1,finalidad_codigo FROM criterika.solicitud_finalidades WHERE solicitud_id=$2',
            [resolution, id],
          );
        await tx.query(
          "UPDATE criterika.solicitudes_privacidad SET estado='RESUELTA',version=version+1 WHERE id=$1",
          [id],
        );
        return { id: resolution };
      },
      clock,
    );
  }
  async execute(
    admin: VerifiedAdmin,
    id: string,
    notificationEvidence: string,
    clock = () => new Date(),
  ) {
    requireUuid(id);
    requireReason(notificationEvidence);
    return this.admin(
      admin,
      async (tx, at) => {
        const request = await lockCase(tx, id);
        if (request.estado === 'COMPLETADA') return { status: request.estado };
        if (request.estado === 'EN_EJECUCION') {
          // Open only because of a justified hold: it closes once it lapses.
          const released =
            request.tipo === 'CANCELACION'
              ? []
              : await releaseExpiredHolds(tx, at, id);
          return { status: released.length ? 'COMPLETADA' : request.estado };
        }
        if (request.estado !== 'RESUELTA' || !request.identidad_verificada_en)
          throw new PrivacyOperationError('IDENTITY_VERIFICATION_REQUIRED');
        const resolution = (
          await tx.query(
            'SELECT * FROM criterika.resoluciones_privacidad WHERE solicitud_id=$1',
            [id],
          )
        ).rows[0];
        if (!resolution) throw new PrivacyOperationError('RESOLUTION_REQUIRED');
        await tx.query(
          "INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado,notificada_en) VALUES($1,'ADMINISTRADOR',$2,$3)",
          [id, notificationEvidence, at],
        );
        await tx.query(
          "UPDATE criterika.solicitudes_privacidad SET notificada_resolucion_en=$2,limite_ejecucion_en=$2::timestamptz+interval '15 days' WHERE id=$1",
          [id, at],
        );
        if (resolution.resultado === 'IMPROCEDENTE') {
          await completeCase(tx, id, at);
          return { status: 'COMPLETADA' };
        }
        // Identity verification links the holder; nothing runs without one.
        if (!request.titular_cuenta_id)
          throw new PrivacyOperationError('HOLDER_REQUIRED');
        if (request.tipo === 'ACCESO')
          return { status: 'READY_FOR_PRIVATE_EXPORT' };
        if (request.tipo === 'CANCELACION')
          return enqueueCancellation(tx, request.titular_cuenta_id, id, at);
        if (request.tipo === 'RECTIFICACION')
          for (const change of resolution.rectificaciones_aprobadas as {
            campo: string;
            valor: string;
          }[]) {
            if (
              !['nombre', 'apellidos', 'fecha_nacimiento'].includes(
                change.campo,
              )
            )
              throw new PrivacyOperationError('INVALID_RECTIFICATION');
            if (
              change.campo === 'fecha_nacimiento' &&
              (!/^\d{4}-\d{2}-\d{2}$/.test(change.valor) ||
                new Date(change.valor) >
                  new Date(
                    Date.UTC(
                      at.getUTCFullYear() - 18,
                      at.getUTCMonth(),
                      at.getUTCDate(),
                    ),
                  ))
            )
              throw new PrivacyOperationError('INVALID_BIRTH_DATE');
            await tx.query(
              `UPDATE criterika.cuentas SET "${change.campo}"=$2,version=version+1 WHERE id=$1 AND rol='JUGADOR'`,
              [request.titular_cuenta_id, change.valor],
            );
          }
        if (request.tipo === 'OPOSICION' || request.tipo === 'REVOCACION') {
          const purposes = (
            await tx.query(
              'SELECT finalidad_codigo FROM criterika.resolucion_finalidades WHERE resolucion_id=$1',
              [resolution.id],
            )
          ).rows;
          if (!purposes.length)
            throw new PrivacyOperationError('PURPOSE_REQUIRED');
          for (const purpose of purposes)
            await tx.query(
              'INSERT INTO criterika.restricciones_tratamiento(jugador_id,finalidad_codigo,resolucion_id,aplicada_en) VALUES($1,$2,$3,$4)',
              [
                request.titular_cuenta_id,
                purpose.finalidad_codigo,
                resolution.id,
                at,
              ],
            );
          await tx.query(
            'UPDATE criterika.sesiones SET revocada_en=COALESCE(revocada_en,$2) WHERE cuenta_id=$1',
            [request.titular_cuenta_id, at],
          );
        }
        return { status: await completeCase(tx, id, at) };
      },
      clock,
    );
  }
  async confirmAccessDelivery(
    admin: VerifiedAdmin,
    id: string,
    reason: string,
    clock = () => new Date(),
  ) {
    requireUuid(id);
    requireReason(reason);
    return this.admin(
      admin,
      async (tx, at) => {
        const request = await lockCase(tx, id);
        if (
          request.tipo !== 'ACCESO' ||
          request.estado !== 'RESUELTA' ||
          !request.identidad_verificada_en
        )
          throw new PrivacyOperationError('CASE_STATE_CONFLICT');
        await tx.query(
          "INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado,notificada_en) VALUES($1,'ADMINISTRADOR',$2,$3)",
          [id, reason, at],
        );
        return { status: await completeCase(tx, id, at) };
      },
      clock,
    );
  }
  async providerReceipt(
    admin: VerifiedAdmin,
    jobId: string,
    receipt: Buffer,
    clock = () => new Date(),
  ) {
    requireUuid(jobId);
    if (receipt.length < 20 || receipt.length > 1_000_000)
      throw new PrivacyOperationError('PROVIDER_RECEIPT_REQUIRED');
    return this.admin(
      admin,
      async (tx, at) => {
        const { rowCount } = await tx.query(
          `UPDATE control_sql.trabajos_eliminacion SET prueba_proveedores_sha256=$2,proveedores_confirmados_en=$3,confirmada_por=$4 WHERE id=$1 AND completada_en IS NULL AND fase='PROVEEDORES'`,
          [
            jobId,
            createHash('sha256').update(receipt).digest(),
            at,
            admin.accountId,
          ],
        );
        if (rowCount !== 1) throw new PrivacyOperationError('JOB_NOT_FOUND');
        return { recorded: true };
      },
      clock,
    );
  }
}
/** Response term counted from reception, shared by every admission channel. */
export const PRIVACY_RESPONSE_DAYS = 20;

/**
 * Admission of a case, shared by the operator CLI, the player's own HTTP route
 * and the external channel. For an account: locks it and takes the name and
 * notification channel from it. For the external channel (`requester`): no
 * account is linked, since the requester may be a representative; the
 * operator links the holder when verifying identity. Uses the ID as folio and
 * starts the response term at `at`. Rectifications use the internal field
 * names that execute() applies. Returns null when the account does not exist.
 */
export async function admitPrivacyCase(
  tx: PoolClient,
  input: (
    | { accountId: string; requester?: undefined }
    | { accountId?: undefined; requester: { name: string; email: string } }
  ) & {
    type: PrivacyKind;
    scope: 'TODOS_MIS_DATOS' | 'DATOS_ESPECIFICOS';
    description: string;
    rectifications: { campo: string; valor: string }[];
    purposes: readonly string[];
  },
  at: Date,
): Promise<{ id: string } | null> {
  let holder: { id: string | null; name: string; email: string };
  if (input.requester) {
    holder = { id: null, ...input.requester };
  } else {
    const account = (
      await tx.query(
        "SELECT nombre,correo_presentacion FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR' FOR UPDATE",
        [input.accountId],
      )
    ).rows[0];
    if (!account) return null;
    holder = {
      id: input.accountId,
      name: account.nombre,
      email: account.correo_presentacion,
    };
  }
  const id = randomUUID();
  await tx.query(
    `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,rectificaciones_solicitadas,recibida_en,limite_respuesta_en)
    VALUES($1::uuid,$1::uuid::text,$2,$3,$4,$5,$6,$7,$8,$9,$9::timestamptz+make_interval(days=>$10))`,
    [
      id,
      holder.id,
      holder.name,
      holder.email,
      input.type,
      input.scope,
      input.description,
      JSON.stringify(input.rectifications),
      at,
      PRIVACY_RESPONSE_DAYS,
    ],
  );
  for (const purpose of new Set(input.purposes))
    await tx.query(
      'INSERT INTO criterika.solicitud_finalidades VALUES($1,$2)',
      [id, purpose],
    );
  return { id };
}

async function lockCase(tx: PoolClient, id: string): Promise<PrivacyCase> {
  const row = (
    await tx.query<PrivacyCase>(
      'SELECT * FROM criterika.solicitudes_privacidad WHERE id=$1 FOR UPDATE',
      [id],
    )
  ).rows[0];
  if (!row) throw new PrivacyOperationError('CASE_NOT_FOUND');
  return row;
}
/**
 * The approved address of a rectification that the holder has not confirmed.
 * The confirmation is a durable fact of the case, recorded on its operational
 * step (`correoConfirmado`) in the transaction that applies the change. It is
 * not deduced from the account, which later cases may change, nor from the
 * token, which retention deletes. Null when the case approved no address or
 * its confirmation is recorded. `until`
 * is the expiry of the newest live confirmation token, or `at` when there is
 * none (never issued, expired, or cleaned up): then it can be issued again.
 */
export async function unconfirmedEmail(
  tx: PoolClient,
  requestId: string,
  at: Date,
): Promise<{ accountId: string; email: string; until: Date } | null> {
  const { rows } = await tx.query<{
    account: string;
    email: string;
    until: Date | null;
  }>(
    `SELECT c.id AS account,lower(a.valor) AS email,
            (SELECT max(d.expira_en) FROM criterika.desafios_verificacion d
              WHERE d.solicitud_privacidad_id=s.id AND d.finalidad='RECTIFICACION_CORREO'
                AND d.usado_en IS NULL AND d.expira_en>$2) AS until
       FROM criterika.solicitudes_privacidad s
       JOIN criterika.resoluciones_privacidad r ON r.solicitud_id=s.id AND r.resultado IN ('PROCEDENTE','PARCIAL')
       JOIN criterika.cuentas c ON c.id=s.titular_cuenta_id
       CROSS JOIN LATERAL (SELECT e->>'valor' AS valor FROM jsonb_array_elements(r.rectificaciones_aprobadas) e
                            WHERE e->>'campo'='correo' LIMIT 1) a
      WHERE s.id=$1 AND s.tipo='RECTIFICACION'
        AND NOT EXISTS (SELECT 1 FROM criterika.pasos_ejecucion_privacidad p
                         JOIN criterika.ejecuciones_privacidad e ON e.id=p.ejecucion_id
                        WHERE e.solicitud_id=s.id AND p.tipo='DATOS_OPERATIVOS'
                          AND p.evidencia_minima->>'correoConfirmado'='true')`,
    [requestId, at],
  );
  const row = rows[0];
  return row
    ? { accountId: row.account, email: row.email, until: row.until ?? at }
    : null;
}

export async function completeCase(
  tx: PoolClient,
  id: string,
  at: Date,
): Promise<'COMPLETADA' | 'EN_EJECUCION'> {
  const hold = (
    await tx.query<{ until: Date | null; active: boolean }>(
      'SELECT bloqueo_hasta AS until,COALESCE(bloqueo_hasta>$2,false) AS active FROM criterika.resoluciones_privacidad WHERE solicitud_id=$1',
      [id, at],
    )
  ).rows[0];
  const execution = await beginCaseExecution(tx, id, at);
  const held = Boolean(execution) && hold?.active === true;
  // An approved address that the account does not hold yet is an effect still
  // pending. The case decides it by the account itself, never by the token,
  // which retention deletes once it is used or expired.
  const awaiting = execution ? await unconfirmedEmail(tx, id, at) : null;
  if (execution) {
    await tx.query(
      `UPDATE criterika.pasos_ejecucion_privacidad SET estado='COMPLETADO',completado_en=$2,
         evidencia_minima=(evidencia_minima-'espera')||jsonb_build_object('aplica',tipo='DATOS_OPERATIVOS' OR (tipo='BLOQUEO_JUSTIFICADO' AND $3::boolean)),codigo_error=NULL
       WHERE ejecucion_id=$1 AND NOT (tipo='BLOQUEO_JUSTIFICADO' AND $4::boolean) AND NOT (tipo='DATOS_OPERATIVOS' AND $5::boolean)`,
      [execution, at, hold?.until != null, held, awaiting !== null],
    );
    if (held) {
      await tx.query(
        `UPDATE criterika.pasos_ejecucion_privacidad SET estado='BLOQUEADO',vencimiento_en=$2,reintentar_en=$2,
           evidencia_minima=jsonb_build_object('aplica',true),completado_en=NULL
         WHERE ejecucion_id=$1 AND tipo='BLOQUEO_JUSTIFICADO'`,
        [execution, hold!.until],
      );
    }
    if (awaiting) {
      await tx.query(
        `UPDATE criterika.pasos_ejecucion_privacidad SET estado='EN_PROCESO',vencimiento_en=$2,reintentar_en=$2,
           evidencia_minima=jsonb_build_object('aplica',true,'espera','CONFIRMACION_CORREO'),completado_en=NULL
         WHERE ejecucion_id=$1 AND tipo='DATOS_OPERATIVOS'`,
        [execution, awaiting.until],
      );
    }
    if (!held && !awaiting) {
      await tx.query(
        "UPDATE criterika.ejecuciones_privacidad SET estado='COMPLETADA',completada_en=$2 WHERE id=$1",
        [execution, at],
      );
    }
  }
  if (held || awaiting) {
    await tx.query(
      "UPDATE criterika.solicitudes_privacidad SET estado='EN_EJECUCION',version=version+(estado<>'EN_EJECUCION')::int WHERE id=$1",
      [id],
    );
    return 'EN_EJECUCION';
  }
  await tx.query(
    "UPDATE criterika.solicitudes_privacidad SET estado='COMPLETADA',expira_informacion_personal_en=$2::timestamptz+interval '30 days',version=version+1 WHERE id=$1",
    [id, at],
  );
  return 'COMPLETADA';
}

/**
 * Closes the cases whose hold has lapsed and whose effect was already applied.
 * A cancellation is not closed here: its erasure job completes it.
 */
export async function releaseExpiredHolds(
  tx: PoolClient,
  at: Date,
  id?: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT s.id FROM criterika.solicitudes_privacidad s
       JOIN criterika.resoluciones_privacidad r ON r.solicitud_id=s.id
      WHERE s.estado='EN_EJECUCION' AND s.tipo<>'CANCELACION' AND r.bloqueo_hasta<=$1
        AND ($2::uuid IS NULL OR s.id=$2::uuid)
      ORDER BY s.id FOR UPDATE OF s`,
    [at, id ?? null],
  );
  const closed: string[] = [];
  for (const row of rows)
    if ((await completeCase(tx, row.id, at)) === 'COMPLETADA')
      closed.push(row.id);
  return closed;
}
/**
 * Restricts the account for its cancellation: no ordinary use, every session
 * revoked and the active attempt cancelled without consumption. Shared by the
 * owner's confirmation and by the enqueueing of the resolved request; it
 * repeats harmlessly on an account that is already restricted.
 */
export async function restrictAccountForCancellation(
  tx: PoolClient,
  accountId: string,
  at: Date,
) {
  const account = (
    await tx.query(
      "SELECT id FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR' FOR UPDATE",
      [accountId],
    )
  ).rows[0];
  if (!account) throw new PrivacyOperationError('ACCOUNT_NOT_FOUND');
  await tx.query(
    "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO',version=version+1 WHERE id=$1",
    [accountId],
  );
  await tx.query(
    'UPDATE criterika.sesiones SET revocada_en=COALESCE(revocada_en,$2) WHERE cuenta_id=$1',
    [accountId, at],
  );
  const game = new GameplayRepository();
  const attempt = await game.lockActiveAttempt(tx, accountId);
  if (attempt)
    await game.finishAttempt(tx, {
      intentoId: attempt.id,
      estado: 'CANCELADO',
      motivoFinalizacion: 'PRIVACIDAD',
      finalizadoEn: at,
    });
}
/**
 * Restricts the account and enqueues its erasure. The operator inserts the job
 * with the maintenance role; the API role has no privilege on the queue, so
 * the administrative API (`through: 'API'`) enqueues with the definer function
 * `criterika.encolar_eliminacion_cuenta`, which re-checks the case, the hold
 * and the restriction of the account, and records the erasure control, before
 * it inserts anything.
 */
export async function enqueueCancellation(
  tx: PoolClient,
  accountId: string,
  requestId: string | null,
  at: Date,
  through: 'MAINTENANCE' | 'API' = 'MAINTENANCE',
) {
  await assertErasureAllowed(tx, accountId, at);
  await restrictAccountForCancellation(tx, accountId, at);
  if (through === 'MAINTENANCE') {
    const control = randomUUID();
    await tx.query(
      `INSERT INTO criterika.controles_eliminacion(id,sujeto_tecnico_id,clave_control_externo,registrado_en) VALUES($1::uuid,$2,$1::uuid::text,$3) ON CONFLICT(sujeto_tecnico_id) DO NOTHING`,
      [control, accountId, at],
    );
  }
  const { rows } =
    through === 'API'
      ? await tx.query<{ id: string }>(
          'SELECT criterika.encolar_eliminacion_cuenta($1::uuid) AS id',
          [requestId],
        )
      : await tx.query(
          `INSERT INTO control_sql.trabajos_eliminacion(cuenta_id,solicitud_id,control_id,creada_en) SELECT $1,$2,id,$3 FROM criterika.controles_eliminacion WHERE sujeto_tecnico_id=$1 ON CONFLICT(cuenta_id) DO UPDATE SET cuenta_id=EXCLUDED.cuenta_id RETURNING id`,
          [accountId, requestId, at],
        );
  if (requestId) await beginCaseExecution(tx, requestId, at);
  if (requestId)
    await tx.query(
      "UPDATE criterika.solicitudes_privacidad SET estado='EN_EJECUCION',version=version+1 WHERE id=$1",
      [requestId],
    );
  return { status: 'EN_EJECUCION', jobId: rows[0].id as string };
}
