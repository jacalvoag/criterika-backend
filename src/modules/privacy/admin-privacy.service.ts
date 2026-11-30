import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import { retentionGate } from '../../database/retention-gate.js';
import {
  authorizePrivacyAdministrator,
  PrivacyOperationError,
} from '../../operations/privacy/admin-authorization.js';
import { PersonalExport } from '../../operations/privacy/personal-export.js';
import type { PrivateObjectReader } from '../../operations/privacy/personal-export.js';
import type { EmailRectification } from './email-rectification.js';
import type { PrivacyNotices } from './privacy-notices.js';
import {
  completeCase,
  enqueueCancellation,
  releaseExpiredHolds,
} from '../../operations/privacy/privacy-cases.js';
import { beginCaseExecution } from '../../operations/privacy/privacy-execution.js';
import type { AdminPageCursor } from '../security/admin-page-cursor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { AdminSnapshotReader } from '../security/admin-snapshot-reader.js';
import { runSensitiveAdminWrite } from '../security/admin-sensitive-write.js';
import type {
  AdminWriteExecutor,
  AdminWriteRejectionCode,
  ProblemDetailError,
} from '../security/admin-write-executor.js';
import {
  runAdminWrite,
  type WriteOutcome,
} from '../security/admin-write-service.js';
import {
  CORRECTION_COLUMNS,
  isCivilDate,
  type CorrectionField,
  type ExtensionFields,
  type IdentityCheckFields,
  type MessageFields,
  type PrivacyQuery,
  type ResolutionFields,
} from './admin-privacy-request.js';
import type {
  ExecutionRow,
  MessageRow,
  PostgresAdminPrivacyRepository,
  PrivacyRequestDetail,
  PrivacyRequestRow,
  ResolutionRow,
} from './repositories/admin-privacy.repository.js';

const DAY_MS = 86_400_000;
/** Days a phase lasts (and the extension that may add the same number of days). */
const RESPONSE_DAYS = 20;
const EXECUTION_DAYS = 15;
/** A hold of data never exceeds what the conservation holds allow. */
const MAX_HOLD_DAYS = 180;

export interface AdminPrivacyDependencies {
  reader: AdminSnapshotReader;
  executor: AdminWriteExecutor;
  runner: TransactionRunner;
  privacy: PostgresAdminPrivacyRepository;
  identity: {
    identityConfirmedAt(
      tx: PoolClient,
      sessionId: string,
    ): Promise<Date | null>;
  };
  objects: PrivateObjectReader;
  emails: EmailRectification;
  notices: PrivacyNotices;
  requestCursors: AdminPageCursor;
  clock?: () => Date;
}

const REVERSE: Record<string, CorrectionField> = Object.fromEntries(
  (Object.entries(CORRECTION_COLUMNS) as [CorrectionField, string][]).map(
    ([field, column]) => [column, field],
  ),
);

interface CorrectionView {
  campo: CorrectionField;
  valor: string;
}
export interface PrivacyResolutionView {
  resultado: ResolutionRow['resultado'];
  motivo: string;
  fundamento: string;
  rectificacionesAprobadas: CorrectionView[];
  finalidadesAfectadasIds: string[];
  bloqueoHasta: string | null;
  datosConservados: string[];
}
export interface PrivacyMessageView {
  id: string;
  creadoEn: string;
  mensaje: string;
}
export interface PrivacyExecutionView {
  id: string;
  solicitudId: string;
  estado: ExecutionRow['estado'];
  iniciadaEn: string;
  completadaEn: string | null;
  pasosPendientes: string[];
  codigoError: string | null;
}
export interface PrivacyRequestView {
  id: string;
  folio: string;
  tipo: PrivacyRequestRow['tipo'];
  estado: PrivacyRequestRow['estado'];
  alcance: PrivacyRequestRow['alcance'];
  descripcion: string;
  creadaEn: string;
  limiteRespuestaEn: string;
  limiteEjecucionEn: string | null;
  identidadVerificada: boolean;
  resolucion: PrivacyResolutionView | null;
  completadaEn: string | null;
  version: number;
  usuarioId: string | null;
  nombreSolicitante: string;
  correoNotificaciones: string;
  evidenciasMediaIds: string[];
  mensajes: PrivacyMessageView[];
  ejecuciones: PrivacyExecutionView[];
  rectificacionesSolicitadas: CorrectionView[];
  finalidadesSolicitadasIds: string[];
  /** Email notices of the case; accepted by the SMTP server is not received by the holder. */
  avisos: PrivacyNoticeView[];
}

export interface PrivacyNoticeView {
  id: string;
  tipo: 'MENSAJE' | 'AMPLIACION' | 'RESOLUCION';
  estado: 'PENDIENTE' | 'ENVIADO' | 'ERROR';
  intentos: number;
  creadoEn: string;
  aceptadoSmtpEn: string | null;
}

export type PrivacyReadResult<T> =
  | { kind: 'ok'; value: T }
  | {
      kind: 'rejected';
      code: 'AUTHENTICATION_REQUIRED' | 'RESOURCE_NOT_FOUND' | 'INVALID_CURSOR';
    };
export type PrivacyWriteResult<T> =
  | { kind: 'saved'; status: number; body: T | null; replayed: boolean }
  | {
      kind: 'rejected';
      code: AdminWriteRejectionCode;
      errors?: readonly ProblemDetailError[];
    };
export type PrivacyExportResult =
  | { kind: 'ok'; data: unknown; at: Date }
  | {
      kind: 'rejected';
      code:
        | 'AUTHENTICATION_REQUIRED'
        | 'REAUTHENTICATION_REQUIRED'
        | 'RESOURCE_NOT_FOUND'
        | 'IDENTITY_NOT_VERIFIED'
        | 'STATE_CONFLICT'
        | 'SERVICE_UNAVAILABLE';
    };

const versionOf = (value: string): number => {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1)
    throw new PersistenceInvariantError('Versión almacenada inválida.');
  return version;
};

const corrections = (stored: unknown): CorrectionView[] => {
  if (!Array.isArray(stored)) return [];
  return (stored as { campo: string; valor: string }[]).flatMap((item) => {
    const campo = REVERSE[item.campo];
    return campo ? [{ campo, valor: item.valor }] : [];
  });
};

export function projectExecution(row: ExecutionRow): PrivacyExecutionView {
  return {
    id: row.id,
    solicitudId: row.solicitudId,
    estado: row.estado,
    iniciadaEn: row.iniciadaEn.toISOString(),
    completadaEn: row.completadaEn?.toISOString() ?? null,
    pasosPendientes: row.pending,
    codigoError: row.codigoError,
  };
}

export function projectMessage(row: MessageRow): PrivacyMessageView {
  return {
    id: row.id,
    creadoEn: row.creadaEn.toISOString(),
    mensaje: row.mensaje,
  };
}

function projectResolution(row: ResolutionRow): PrivacyResolutionView {
  return {
    resultado: row.resultado,
    motivo: row.motivo,
    fundamento: row.fundamento,
    rectificacionesAprobadas: corrections(row.rectificaciones),
    finalidadesAfectadasIds: row.purposes,
    bloqueoHasta: row.bloqueoHasta?.toISOString() ?? null,
    datosConservados: Array.isArray(row.datosConservados)
      ? (row.datosConservados as string[])
      : [],
  };
}

/**
 * The date a closed case was completed on: completing it stamps the end of the
 * conservation of its personal information thirty days later, so the day is
 * recovered from that stamp.
 */
const completedAt = (row: PrivacyRequestRow): Date | null =>
  row.estado === 'COMPLETADA' && row.expiraInformacionEn
    ? new Date(+row.expiraInformacionEn - 30 * DAY_MS)
    : null;

export function projectRequest(
  detail: PrivacyRequestDetail,
): PrivacyRequestView {
  const { row } = detail;
  return {
    id: row.id,
    folio: row.folio,
    tipo: row.tipo,
    estado: row.estado,
    alcance: row.alcance,
    descripcion: row.descripcion,
    creadaEn: row.recibidaEn.toISOString(),
    limiteRespuestaEn: row.limiteRespuestaEn.toISOString(),
    limiteEjecucionEn: row.limiteEjecucionEn?.toISOString() ?? null,
    identidadVerificada: row.identidadVerificadaEn !== null,
    resolucion: detail.resolution ? projectResolution(detail.resolution) : null,
    completadaEn: completedAt(row)?.toISOString() ?? null,
    version: versionOf(row.version),
    usuarioId: row.titularCuentaId,
    nombreSolicitante: row.nombreSolicitante,
    correoNotificaciones: row.correoNotificaciones,
    evidenciasMediaIds: detail.evidence,
    mensajes: detail.messages.map(projectMessage),
    ejecuciones: detail.executions.map(projectExecution),
    rectificacionesSolicitadas: corrections(row.rectificaciones),
    finalidadesSolicitadasIds: detail.requestedPurposes,
    avisos: detail.notices.map((n) => ({
      id: n.id,
      tipo: n.tipo,
      estado: n.estado,
      intentos: n.intentos,
      creadoEn: n.creadoEn.toISOString(),
      aceptadoSmtpEn: n.aceptadoSmtpEn?.toISOString() ?? null,
    })),
  };
}

export const privacyEtag = (version: number) => `"v${version}"`;

interface Write {
  key: string;
  requestId: string;
  expectedVersion: bigint;
}

const invalid = (path: string, code: string, message: string) =>
  ({ kind: 'invalid', errors: [{ path, code, message }] }) as const;

/** Domain refusals of the shared privacy operations, as outcomes of a write. */
function refusal(error: unknown): WriteOutcome<never> {
  if (error instanceof PrivacyOperationError) {
    if (error.code === 'ACCOUNT_NOT_FOUND') return { kind: 'not_found' };
    return { kind: 'state_conflict' };
  }
  throw error;
}

/**
 * Privacy cases for the administrators. Every write locks the case, compares
 * its version and decides on the locked row; the audit rows, the key and the
 * change are confirmed together by the executor. Resolving and executing, and
 * the export, also demand a recent confirmation of identity. The case logic
 * that already existed for the operator (completion, cancellation queue,
 * steps) is reused, not copied.
 */
export class AdminPrivacyService {
  constructor(private readonly d: AdminPrivacyDependencies) {}

  private now() {
    return (this.d.clock ?? (() => new Date()))();
  }

  private identity() {
    return { identity: this.d.identity, clock: () => this.now() };
  }

  async listRequests(
    admin: VerifiedAdmin,
    requestId: string,
    query: PrivacyQuery,
  ): Promise<
    PrivacyReadResult<{
      items: PrivacyRequestView[];
      nextCursor: string | null;
    }>
  > {
    const binding = [
      admin.accountId.toLowerCase(),
      query.estado ?? '',
      query.tipo ?? '',
    ];
    let after: { requestId: string } | undefined;
    if (query.cursor !== undefined) {
      const decoded = this.d.requestCursors.decode(query.cursor, binding);
      if (!decoded.ok) return { kind: 'rejected', code: 'INVALID_CURSOR' };
      after = { requestId: decoded.anchorId };
    }
    try {
      const read = await this.d.reader.read(admin, requestId, (tx) =>
        this.d.privacy.list(
          tx,
          { estado: query.estado, tipo: query.tipo },
          query.limit,
          after,
        ),
      );
      if (!read.authorized)
        return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
      return {
        kind: 'ok',
        value: {
          items: read.value.items.map(projectRequest),
          nextCursor: read.value.nextPosition
            ? this.d.requestCursors.encode(
                read.value.nextPosition.requestId,
                binding,
              )
            : null,
        },
      };
    } catch (error) {
      if (
        after &&
        error instanceof PersistenceInvariantError &&
        error.message === 'Posición de solicitudes inválida.'
      )
        return { kind: 'rejected', code: 'INVALID_CURSOR' };
      throw error;
    }
  }

  async getRequest(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<PrivacyReadResult<PrivacyRequestView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const detail = await this.d.privacy.get(tx, id);
      return detail && projectRequest(detail);
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  async getExecution(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<PrivacyReadResult<PrivacyExecutionView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx) => {
      const row = await this.d.privacy.getExecution(tx, id);
      return row && projectExecution(row);
    });
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    if (!read.value) return { kind: 'rejected', code: 'RESOURCE_NOT_FOUND' };
    return { kind: 'ok', value: read.value };
  }

  /** The case the write is about, locked, at the version the client saw. */
  private async open(
    tx: PoolClient,
    id: string,
    expected: bigint,
  ): Promise<
    | { ok: true; row: PrivacyRequestRow }
    | { ok: false; outcome: WriteOutcome<never> }
  > {
    await retentionGate(tx);
    await tx.query("SELECT set_config('criterika.purga','false',true)");
    const row = await this.d.privacy.lock(tx, id);
    if (!row) return { ok: false, outcome: { kind: 'not_found' } };
    if (BigInt(row.version) !== expected)
      return { ok: false, outcome: { kind: 'version_conflict' } };
    return { ok: true, row };
  }

  recordIdentityCheck(
    admin: VerifiedAdmin,
    input: Write & { id: string; fields: IdentityCheckFields },
  ): Promise<PrivacyWriteResult<PrivacyRequestView>> {
    return runAdminWrite<PrivacyRequestView, PrivacyRequestView>(
      this.d.executor,
      admin,
      {
        method: 'POST',
        route: `/api/v1/admin/privacy/requests/${input.id}/identity-checks`,
        key: input.key,
        requestId: input.requestId,
        motivo: 'Registrar verificación de identidad de privacidad.',
        fingerprint: {
          ...input.fields,
          version: String(input.expectedVersion),
        },
        status: 200,
        run: async (tx) => {
          const opened = await this.open(tx, input.id, input.expectedVersion);
          if (!opened.ok) return opened.outcome;
          if (
            opened.row.estado !== 'RECIBIDA' &&
            opened.row.estado !== 'VERIFICANDO_IDENTIDAD'
          )
            return { kind: 'state_conflict' };
          const attached = await this.d.privacy.attachedEvidence(
            tx,
            input.id,
            input.fields.evidenciasMediaIds,
          );
          if (attached !== input.fields.evidenciasMediaIds.length)
            return invalid(
              '/evidenciasMediaIds',
              'EVIDENCE_NOT_OF_REQUEST',
              'Cada evidencia debe ser un adjunto de este expediente.',
            );
          await this.d.privacy.recordVerification(tx, {
            requestId: input.id,
            resultado: input.fields.resultado,
            motivo: input.fields.motivo,
            evidence: input.fields.evidenciasMediaIds,
            at: this.now(),
          });
          return {
            kind: 'saved',
            value: projectRequest(await this.d.privacy.detail(tx, input.id)),
          };
        },
        project: (value) => value as never,
      },
    );
  }

  sendMessage(
    admin: VerifiedAdmin,
    input: Write & { id: string; fields: MessageFields },
  ): Promise<PrivacyWriteResult<PrivacyMessageView>> {
    return runAdminWrite<PrivacyMessageView, PrivacyMessageView>(
      this.d.executor,
      admin,
      {
        method: 'POST',
        route: `/api/v1/admin/privacy/requests/${input.id}/messages`,
        key: input.key,
        requestId: input.requestId,
        // The text of the message is private: the audit keeps only that one was sent.
        motivo: 'Registrar comunicación del trámite de privacidad.',
        fingerprint: {
          ...input.fields,
          version: String(input.expectedVersion),
        },
        status: 201,
        run: async (tx) => {
          const opened = await this.open(tx, input.id, input.expectedVersion);
          if (!opened.ok) return opened.outcome;
          if (opened.row.estado === 'COMPLETADA')
            return { kind: 'state_conflict' };
          const message = await this.d.privacy.addMessage(
            tx,
            input.id,
            input.fields.mensaje,
          );
          await this.d.notices.enqueue(tx, {
            requestId: input.id,
            tipo: 'MENSAJE',
            referenceId: message.id,
            email: opened.row.correoNotificaciones,
            folio: opened.row.folio,
            detalle: null,
            at: message.creadaEn,
          });
          return { kind: 'saved', value: projectMessage(message) };
        },
        project: (value) => value as never,
      },
    );
  }

  extendDeadline(
    admin: VerifiedAdmin,
    input: Write & { id: string; fields: ExtensionFields },
  ): Promise<PrivacyWriteResult<PrivacyRequestView>> {
    return runAdminWrite<PrivacyRequestView, PrivacyRequestView>(
      this.d.executor,
      admin,
      {
        method: 'POST',
        route: `/api/v1/admin/privacy/requests/${input.id}/extensions`,
        key: input.key,
        requestId: input.requestId,
        motivo: input.fields.motivo,
        fingerprint: {
          ...input.fields,
          version: String(input.expectedVersion),
        },
        status: 200,
        run: async (tx) => {
          const opened = await this.open(tx, input.id, input.expectedVersion);
          if (!opened.ok) return opened.outcome;
          const { row } = opened;
          const at = this.now();
          const response = input.fields.fase === 'RESPUESTA';
          const phaseOpen = response
            ? ['RECIBIDA', 'VERIFICANDO_IDENTIDAD', 'EN_REVISION'].includes(
                row.estado,
              )
            : ['RESUELTA', 'EN_EJECUCION'].includes(row.estado);
          const previous = response
            ? row.limiteRespuestaEn
            : row.limiteEjecucionEn;
          // Only an open phase and a deadline not yet past: no retroactive cover.
          if (!phaseOpen || !previous || previous <= at)
            return { kind: 'state_conflict' };
          if (
            await this.d.privacy.extensionExists(
              tx,
              input.id,
              input.fields.fase,
            )
          )
            return { kind: 'state_conflict' };
          const next = new Date(
            +previous + (response ? RESPONSE_DAYS : EXECUTION_DAYS) * DAY_MS,
          );
          const extensionId = await this.d.privacy.addExtension(tx, {
            requestId: input.id,
            phase: input.fields.fase,
            previous,
            next,
            motivo: input.fields.motivo,
            at,
          });
          // The reason is internal; the holder is told only the new deadline.
          await this.d.notices.enqueue(tx, {
            requestId: input.id,
            tipo: 'AMPLIACION',
            referenceId: extensionId,
            email: row.correoNotificaciones,
            folio: row.folio,
            detalle: next.toISOString(),
            at,
          });
          return {
            kind: 'saved',
            value: projectRequest(await this.d.privacy.detail(tx, input.id)),
          };
        },
        project: (value) => value as never,
      },
    );
  }

  resolve(
    admin: VerifiedAdmin,
    input: Write & { id: string; fields: ResolutionFields },
  ): Promise<PrivacyWriteResult<PrivacyRequestView>> {
    const { fields } = input;
    return runSensitiveAdminWrite<PrivacyRequestView>(
      this.d.executor,
      admin,
      this.identity(),
      {
        method: 'POST',
        route: `/api/v1/admin/privacy/requests/${input.id}/resolutions`,
        key: input.key,
        requestId: input.requestId,
        motivo: 'Resolver solicitud de privacidad.',
        fingerprint: {
          ...fields,
          bloqueoHasta: fields.bloqueoHasta?.toISOString() ?? null,
          version: String(input.expectedVersion),
        },
        status: 200,
        run: async (tx, at, recheck) => {
          const opened = await this.open(tx, input.id, input.expectedVersion);
          if (!opened.ok) return opened.outcome;
          const { row } = opened;
          const early = ['RECIBIDA', 'VERIFICANDO_IDENTIDAD'].includes(
            row.estado,
          );
          if (fields.resultado === 'IMPROCEDENTE') {
            if (!early && row.estado !== 'EN_REVISION')
              return { kind: 'state_conflict' };
          } else if (
            row.estado !== 'EN_REVISION' ||
            !row.identidadVerificadaEn
          ) {
            // Revealing or changing data needs the identity accredited first.
            return early
              ? { kind: 'rejected', code: 'IDENTITY_NOT_VERIFIED' }
              : { kind: 'state_conflict' };
          }
          const problem = await this.checkResolution(tx, row, fields, at);
          if (problem) return problem;
          // The locks above can wait: decide with a fresh confirmation of identity.
          const now = await recheck();
          if (!now)
            return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
          const resolutionId = await this.d.privacy.saveResolution(tx, {
            requestId: input.id,
            resultado: fields.resultado,
            motivo: fields.motivo,
            fundamento: fields.fundamento,
            corrections: fields.rectificacionesAprobadas.map((c) => ({
              campo: CORRECTION_COLUMNS[c.campo],
              valor: c.valor,
            })),
            purposes: fields.finalidadesAfectadasIds,
            kept: fields.datosConservados,
            until: fields.bloqueoHasta,
            at: now,
          });
          await this.d.notices.enqueue(tx, {
            requestId: input.id,
            tipo: 'RESOLUCION',
            referenceId: resolutionId,
            email: row.correoNotificaciones,
            folio: row.folio,
            detalle: fields.resultado,
            at: now,
          });
          return {
            kind: 'saved',
            value: projectRequest(await this.d.privacy.detail(tx, input.id)),
          };
        },
      },
    );
  }

  /** What a resolution may approve for this kind of case; null when it is consistent. */
  private async checkResolution(
    tx: PoolClient,
    row: PrivacyRequestRow,
    fields: ResolutionFields,
    at: Date,
  ): Promise<WriteOutcome<never> | null> {
    if (fields.bloqueoHasta) {
      if (
        +fields.bloqueoHasta <= +at ||
        +fields.bloqueoHasta > +at + MAX_HOLD_DAYS * DAY_MS
      )
        return invalid(
          '/bloqueoHasta',
          'HOLD_OUT_OF_RANGE',
          'El bloqueo debe vencer en el futuro y dentro de 180 días.',
        );
    }
    const approved = fields.rectificacionesAprobadas;
    const requested = corrections(row.rectificaciones);
    if (row.tipo !== 'RECTIFICACION' && approved.length > 0)
      return invalid(
        '/rectificacionesAprobadas',
        'NOT_A_RECTIFICATION',
        'Solo una rectificación aprueba correcciones.',
      );
    for (const change of approved) {
      if (
        !requested.some(
          (item) => item.campo === change.campo && item.valor === change.valor,
        )
      )
        return invalid(
          '/rectificacionesAprobadas',
          'CORRECTION_NOT_REQUESTED',
          'Cada corrección debe ser una de las solicitadas.',
        );
      if (
        change.campo === 'CORREO' &&
        (await this.d.privacy.emailInUse(tx, change.valor, row.titularCuentaId))
      )
        return invalid(
          '/rectificacionesAprobadas',
          'EMAIL_IN_USE',
          'El correo solicitado ya pertenece a otra cuenta.',
        );
      if (change.campo === 'FECHA_NACIMIENTO' && !adult(change.valor, at))
        return invalid(
          '/rectificacionesAprobadas',
          'UNDERAGE_BIRTH_DATE',
          'La fecha de nacimiento debe corresponder a una persona mayor de edad.',
        );
    }
    const effective = fields.resultado !== 'IMPROCEDENTE';
    if (
      effective &&
      row.tipo === 'RECTIFICACION' &&
      (approved.length === 0 ||
        (fields.resultado === 'PROCEDENTE' &&
          approved.length !== requested.length))
    )
      return invalid(
        '/rectificacionesAprobadas',
        'CORRECTIONS_REQUIRED',
        'Una resolución procedente aprueba todas las correcciones solicitadas; una parcial, al menos una.',
      );
    const requestedPurposes = await this.d.privacy.knownPurposes(tx, row.id);
    const purposes = fields.finalidadesAfectadasIds;
    if (
      purposes.some((code) => !requestedPurposes.includes(code)) ||
      (!['OPOSICION', 'REVOCACION'].includes(row.tipo) &&
        purposes.length > 0) ||
      (effective &&
        ['OPOSICION', 'REVOCACION'].includes(row.tipo) &&
        purposes.length === 0)
    )
      return invalid(
        '/finalidadesAfectadasIds',
        'PURPOSES_NOT_REQUESTED',
        'Las finalidades deben ser las solicitadas y solo aplican a oposición o revocación.',
      );
    return null;
  }

  execute(
    admin: VerifiedAdmin,
    input: Write & { id: string; motivo: string },
  ): Promise<PrivacyWriteResult<PrivacyExecutionView | PrivacyRequestView>> {
    return runSensitiveAdminWrite<PrivacyExecutionView | PrivacyRequestView>(
      this.d.executor,
      admin,
      this.identity(),
      {
        method: 'POST',
        route: `/api/v1/admin/privacy/requests/${input.id}/executions`,
        key: input.key,
        requestId: input.requestId,
        motivo: 'Ejecutar resolución de privacidad.',
        fingerprint: {
          motivo: input.motivo,
          version: String(input.expectedVersion),
        },
        status: 202,
        run: async (tx, _at, recheck) => {
          const opened = await this.open(tx, input.id, input.expectedVersion);
          if (!opened.ok) return opened.outcome;
          const { row } = opened;
          const resolved = row.estado === 'RESUELTA';
          // A case kept open only by a justified hold closes once it lapses.
          const releasing =
            row.estado === 'EN_EJECUCION' && row.tipo !== 'CANCELACION';
          if (!resolved && !releasing) return { kind: 'state_conflict' };
          const resolution = await this.d.privacy.resolutionOf(tx, row.id);
          if (!resolution) return { kind: 'state_conflict' };
          // A rejected case has nothing to execute: its closure only records
          // the notification evidence. It reveals nothing, so it does not wait
          // for the identity of the holder.
          if (resolution.resultado === 'IMPROCEDENTE') {
            if (!resolved) return { kind: 'state_conflict' };
            const closedAt = await recheck();
            if (!closedAt)
              return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
            await this.recordNotification(tx, row, input.motivo, closedAt);
            await completeCase(tx, row.id, closedAt);
            return {
              kind: 'saved',
              status: 200,
              value: projectRequest(await this.d.privacy.detail(tx, row.id)),
            };
          }
          if (!row.identidadVerificadaEn)
            return { kind: 'rejected', code: 'IDENTITY_NOT_VERIFIED' };
          const now = await recheck();
          if (!now)
            return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
          if (releasing) {
            const awaiting = await this.d.emails.pending(tx, row.id, now);
            if (awaiting) {
              // The token is still valid, or it expired unused: a new one replaces it.
              if (!awaiting.expired) return { kind: 'state_conflict' };
              const address = (
                resolution.rectificaciones as { campo: string; valor: string }[]
              ).find((change) => change.campo === 'correo');
              if (!address) return { kind: 'state_conflict' };
              await this.d.emails.issue(tx, {
                requestId: row.id,
                accountId: row.titularCuentaId as string,
                email: address.valor,
                at: now,
              });
              // The waiting step takes the expiry of the new token.
              await completeCase(tx, row.id, now);
              return {
                kind: 'saved',
                value: projectExecution(
                  await this.d.privacy.execution(tx, row.id),
                ),
              };
            }
            const released = await releaseExpiredHolds(tx, now, row.id);
            // Still held: there is nothing to execute and nothing is recorded.
            if (released.length === 0) return { kind: 'state_conflict' };
            return {
              kind: 'saved',
              value: projectExecution(
                await this.d.privacy.execution(tx, row.id),
              ),
            };
          }
          try {
            await this.applyResolution(tx, row, resolution, input.motivo, now);
          } catch (error) {
            return refusal(error);
          }
          return {
            kind: 'saved',
            value: projectExecution(await this.d.privacy.execution(tx, row.id)),
          };
        },
      },
    );
  }

  /** The evidence that the resolution was notified, as the administrator reported it. */
  private async recordNotification(
    tx: PoolClient,
    request: PrivacyRequestRow,
    evidence: string,
    at: Date,
  ) {
    await tx.query(
      "INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado,notificada_en) VALUES($1,'ADMINISTRADOR',$2,$3)",
      [request.id, evidence, at],
    );
    await tx.query(
      'UPDATE criterika.solicitudes_privacidad SET notificada_resolucion_en=$2 WHERE id=$1',
      [request.id, at],
    );
  }

  /**
   * The approved actions of a resolution, with the same rules the operator
   * uses: notification evidence first, then what the kind of case requires.
   * Access closes here (its `motivo` records the delivery). A cancellation only
   * enqueues its erasure, through the definer function of migration 0012.
   */
  private async applyResolution(
    tx: PoolClient,
    request: PrivacyRequestRow,
    resolution: ResolutionRow,
    evidence: string,
    at: Date,
  ) {
    await this.recordNotification(tx, request, evidence, at);
    await tx.query(
      "UPDATE criterika.solicitudes_privacidad SET limite_ejecucion_en=$2::timestamptz+interval '15 days' WHERE id=$1",
      [request.id, at],
    );
    if (request.tipo === 'ACCESO') {
      await completeCase(tx, request.id, at);
      return;
    }
    if (request.tipo === 'CANCELACION') {
      // Only the enqueueing is the API's: the physical erasure stays with
      // maintenance, which closes the case when the job completes.
      await enqueueCancellation(
        tx,
        request.titularCuentaId as string,
        request.id,
        at,
        'API',
      );
      return;
    }
    if (request.tipo === 'RECTIFICACION') {
      for (const change of resolution.rectificaciones as {
        campo: string;
        valor: string;
      }[]) {
        if (!Object.values(CORRECTION_COLUMNS).includes(change.campo as never))
          throw new PrivacyOperationError('INVALID_RECTIFICATION');
        // The address changes only when its holder confirms it (below).
        if (change.campo === 'correo') continue;
        if (change.campo === 'fecha_nacimiento' && !adult(change.valor, at))
          throw new PrivacyOperationError('INVALID_BIRTH_DATE');
        await tx.query(
          `UPDATE criterika.cuentas SET "${change.campo}"=$2,version=version+1 WHERE id=$1 AND rol='JUGADOR'`,
          [request.titularCuentaId, change.valor],
        );
      }
      const address = (
        resolution.rectificaciones as { campo: string; valor: string }[]
      ).find((change) => change.campo === 'correo');
      if (address)
        await this.d.emails.issue(tx, {
          requestId: request.id,
          accountId: request.titularCuentaId as string,
          email: address.valor,
          at,
        });
    } else {
      if (!resolution.purposes.length)
        throw new PrivacyOperationError('PURPOSE_REQUIRED');
      for (const purpose of resolution.purposes)
        await tx.query(
          'INSERT INTO criterika.restricciones_tratamiento(jugador_id,finalidad_codigo,resolucion_id,aplicada_en) VALUES($1,$2,$3,$4)',
          [request.titularCuentaId, purpose, resolution.id, at],
        );
      await tx.query(
        'UPDATE criterika.sesiones SET revocada_en=COALESCE(revocada_en,$2) WHERE cuenta_id=$1',
        [request.titularCuentaId, at],
      );
    }
    await beginCaseExecution(tx, request.id, at);
    await completeCase(tx, request.id, at);
  }

  /**
   * The report of the holder of an accredited access case. The access is
   * recorded (without the payload) before anything is read, so no disclosure
   * exists without its trace; the report is built by the operator's export
   * and is never stored.
   */
  async exportCase(
    admin: VerifiedAdmin,
    requestId: string,
    id: string,
  ): Promise<PrivacyExportResult> {
    const clock = () => this.now();
    const context = {
      ...admin.actor,
      requestId,
      motivo: 'Acceso acreditado a datos personales del titular.',
    };
    try {
      const verdict = await this.d.runner.run(context, async (tx) => {
        await authorizePrivacyAdministrator(tx, admin, clock);
        const { rows } = await tx.query<{
          titular: string | null;
          tipo: string;
          verificada: boolean;
          procedente: boolean;
        }>(
          `SELECT s.titular_cuenta_id AS titular,s.tipo,s.identidad_verificada_en IS NOT NULL AS verificada,
                  EXISTS(SELECT 1 FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id AND r.resultado IN ('PROCEDENTE','PARCIAL')) AS procedente
             FROM criterika.solicitudes_privacidad s WHERE s.id=$1 FOR SHARE`,
          [id],
        );
        const found = rows[0];
        if (!found) return 'RESOURCE_NOT_FOUND' as const;
        if (found.tipo !== 'ACCESO' || !found.procedente || !found.titular)
          return 'STATE_CONFLICT' as const;
        if (!found.verificada) return 'IDENTITY_NOT_VERIFIED' as const;
        await tx.query(
          'SELECT criterika.registrar_acceso_datos_personales($1::uuid,$2::uuid)',
          [found.titular, id],
        );
        return 'OK' as const;
      });
      if (verdict !== 'OK') return { kind: 'rejected', code: verdict };
      const data = await new PersonalExport(
        this.d.runner,
        this.d.objects,
      ).ofCase(admin, id, clock);
      return { kind: 'ok', data, at: this.now() };
    } catch (error) {
      if (error instanceof PrivacyOperationError) {
        if (error.code === 'RECENT_AUTHENTICATION_REQUIRED')
          return { kind: 'rejected', code: 'REAUTHENTICATION_REQUIRED' };
        if (error.code === 'OPERATION_FORBIDDEN')
          return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
        if (error.code === 'IDENTITY_VERIFICATION_REQUIRED')
          return { kind: 'rejected', code: 'IDENTITY_NOT_VERIFIED' };
        if (error.code === 'CASE_STATE_CONFLICT')
          return { kind: 'rejected', code: 'STATE_CONFLICT' };
        return { kind: 'rejected', code: 'SERVICE_UNAVAILABLE' };
      }
      throw error;
    }
  }
}

/** Not younger than eighteen at `at`. */
function adult(date: string, at: Date): boolean {
  return (
    isCivilDate(date) &&
    new Date(`${date}T00:00:00Z`) <=
      new Date(
        Date.UTC(at.getUTCFullYear() - 18, at.getUTCMonth(), at.getUTCDate()),
      )
  );
}
