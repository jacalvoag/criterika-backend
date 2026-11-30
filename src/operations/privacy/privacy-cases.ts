import { beginCaseExecution } from './privacy-execution.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { EMAIL_CONFIRMATION_TTL_MS } from '../../modules/auth/repositories/security-mail.repository.js';
import {
  isRegistrationMailbox,
  normalizeRegistrationEmail,
} from '../../modules/auth/registration-email.js';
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
        if (
          request.estado === 'EN_EJECUCION' &&
          request.tipo === 'RECTIFICACION'
        ) {
          // Waiting for the new address: running it again re-issues the
          // confirmation (the earlier token stops working), nothing else.
          const pending = await approvedEmail(tx, id);
          if (pending) await issueEmailConfirmation(tx, request, pending, at);
          return { status: request.estado };
        }
        if (['EN_EJECUCION', 'COMPLETADA'].includes(request.estado))
          return { status: request.estado };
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
        let pendingEmail: string | null = null;
        if (request.tipo === 'RECTIFICACION')
          for (const change of resolution.rectificaciones_aprobadas as {
            campo: string;
            valor: string;
          }[]) {
            if (change.campo === 'correo') {
              // Never changed here: the new address must confirm it first.
              pendingEmail = change.valor;
              continue;
            }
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
        if (pendingEmail) {
          await issueEmailConfirmation(tx, request, pendingEmail, at);
          await beginCaseExecution(tx, id, at);
          await tx.query(
            "UPDATE criterika.solicitudes_privacidad SET estado='EN_EJECUCION',version=version+1 WHERE id=$1",
            [id],
          );
          return { status: 'EN_EJECUCION' };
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
        await completeCase(tx, id, at);
        return { status: 'COMPLETADA' };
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
        await completeCase(tx, id, at);
        return { status: 'COMPLETADA' };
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

/** The approved new address of a rectification, if the resolution has one. */
async function approvedEmail(tx: PoolClient, id: string) {
  const { rows } = await tx.query<{ valor: string }>(
    `SELECT c->>'valor' AS valor FROM criterika.resoluciones_privacidad r,
       jsonb_array_elements(r.rectificaciones_aprobadas) c
     WHERE r.solicitud_id=$1 AND r.resultado IN ('PROCEDENTE','PARCIAL') AND c->>'campo'='correo'`,
    [id],
  );
  return rows[0]?.valor ?? null;
}

/**
 * Creates the one-use confirmation for an approved new address, keyed to the
 * holder and the case. No secret exists yet: the security mail worker arms
 * the token when it sends it, so this command needs no mail keys. Earlier
 * confirmations of the case stop working. Uniqueness is checked here and
 * again when the address confirms.
 */
async function issueEmailConfirmation(
  tx: PoolClient,
  request: PrivacyCase,
  raw: string,
  at: Date,
) {
  const email = normalizeRegistrationEmail(raw);
  if (!isRegistrationMailbox(email))
    throw new PrivacyOperationError('INVALID_RECTIFICATION');
  const { rowCount } = await tx.query(
    'SELECT 1 FROM criterika.cuentas WHERE correo_normalizado=$1 AND id<>$2',
    [email, request.titular_cuenta_id],
  );
  if (rowCount) throw new PrivacyOperationError('EMAIL_UNAVAILABLE');
  await tx.query(
    `UPDATE criterika.desafios_verificacion SET usado_en=$2,mensaje_envio_cifrado=NULL
     WHERE solicitud_privacidad_id=$1 AND finalidad='RECTIFICACION_CORREO' AND usado_en IS NULL`,
    [request.id, at],
  );
  await tx.query(
    `INSERT INTO criterika.desafios_verificacion
     (clase,finalidad,cuenta_id,solicitud_privacidad_id,correo_destino,verificador_hash,creado_en,expira_en)
     VALUES('CONFIRMACION_CORREO','RECTIFICACION_CORREO',$1,$2,$3,$4,$5,$6)`,
    [
      request.titular_cuenta_id,
      request.id,
      email,
      randomBytes(32),
      at,
      new Date(at.getTime() + EMAIL_CONFIRMATION_TTL_MS),
    ],
  );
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
export async function completeCase(tx: PoolClient, id: string, at: Date) {
  const execution = await beginCaseExecution(tx, id, at);
  if (execution) {
    await tx.query(
      "UPDATE criterika.pasos_ejecucion_privacidad SET estado='COMPLETADO',completado_en=$2,evidencia_minima=jsonb_build_object('aplica',tipo='DATOS_OPERATIVOS') WHERE ejecucion_id=$1",
      [execution, at],
    );
    await tx.query(
      "UPDATE criterika.ejecuciones_privacidad SET estado='COMPLETADA',completada_en=$2 WHERE id=$1",
      [execution, at],
    );
  }

  await tx.query(
    "UPDATE criterika.solicitudes_privacidad SET estado='COMPLETADA',expira_informacion_personal_en=$2::timestamptz+interval '30 days',version=version+1 WHERE id=$1",
    [id, at],
  );
}
export async function enqueueCancellation(
  tx: PoolClient,
  accountId: string,
  requestId: string | null,
  at: Date,
) {
  await assertErasureAllowed(tx, accountId, at);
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
  const control = randomUUID();
  await tx.query(
    `INSERT INTO criterika.controles_eliminacion(id,sujeto_tecnico_id,clave_control_externo,registrado_en) VALUES($1::uuid,$2,$1::uuid::text,$3) ON CONFLICT(sujeto_tecnico_id) DO NOTHING`,
    [control, accountId, at],
  );
  const { rows } = await tx.query(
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
