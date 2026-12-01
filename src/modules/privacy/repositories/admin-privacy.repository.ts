import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../../database/administrative-read.js';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import type { PrivacyState, PrivacyType } from '../admin-privacy-request.js';

export interface PrivacyRequestRow {
  id: string;
  folio: string;
  titularCuentaId: string | null;
  nombreSolicitante: string;
  correoNotificaciones: string;
  tipo: PrivacyType;
  alcance: 'TODOS_MIS_DATOS' | 'DATOS_ESPECIFICOS';
  descripcion: string;
  rectificaciones: unknown;
  estado: PrivacyState;
  recibidaEn: Date;
  limiteRespuestaEn: Date;
  limiteEjecucionEn: Date | null;
  identidadVerificadaEn: Date | null;
  expiraInformacionEn: Date | null;
  version: string;
}
export interface ResolutionRow {
  id: string;
  solicitudId: string;
  resultado: 'PROCEDENTE' | 'PARCIAL' | 'IMPROCEDENTE';
  motivo: string;
  fundamento: string;
  rectificaciones: unknown;
  datosConservados: unknown;
  bloqueoHasta: Date | null;
  purposes: string[];
}
/** Delivery state of an email notice; SMTP acceptance is the last fact the system knows. */
export interface NoticeRow {
  solicitudId: string;
  id: string;
  tipo: 'MENSAJE' | 'AMPLIACION' | 'RESOLUCION';
  estado: 'PENDIENTE' | 'ENVIADO' | 'ERROR';
  intentos: number;
  creadoEn: Date;
  aceptadoSmtpEn: Date | null;
  codigoError: string | null;
}

export interface MessageRow {
  id: string;
  solicitudId: string;
  creadaEn: Date;
  mensaje: string;
}
export interface ExecutionRow {
  id: string;
  solicitudId: string;
  estado: 'PENDIENTE' | 'EN_PROCESO' | 'COMPLETADA' | 'ERROR';
  iniciadaEn: Date;
  completadaEn: Date | null;
  codigoError: string | null;
  pending: string[];
}
export interface PrivacyRequestDetail {
  row: PrivacyRequestRow;
  resolution: ResolutionRow | null;
  messages: MessageRow[];
  executions: ExecutionRow[];
  evidence: string[];
  requestedPurposes: string[];
  notices: NoticeRow[];
}

const REQUEST = `SELECT s.id,s.folio,s.titular_cuenta_id AS "titularCuentaId",s.nombre_solicitante AS "nombreSolicitante",
  s.correo_notificaciones AS "correoNotificaciones",s.tipo,s.alcance,s.descripcion,
  s.rectificaciones_solicitadas AS rectificaciones,s.estado,s.recibida_en AS "recibidaEn",
  s.limite_respuesta_en AS "limiteRespuestaEn",s.limite_ejecucion_en AS "limiteEjecucionEn",
  s.identidad_verificada_en AS "identidadVerificadaEn",s.expira_informacion_personal_en AS "expiraInformacionEn",
  s.version::text AS version
  FROM criterika.solicitudes_privacidad s`;

const EXECUTION = `SELECT e.id,e.solicitud_id AS "solicitudId",e.estado,e.iniciada_en AS "iniciadaEn",
  e.completada_en AS "completadaEn",e.codigo_error AS "codigoError",
  ARRAY(SELECT p.tipo FROM criterika.pasos_ejecucion_privacidad p
        WHERE p.ejecucion_id=e.id AND p.estado<>'COMPLETADO' ORDER BY p.tipo) AS pending
  FROM criterika.ejecuciones_privacidad e`;

/** Privacy cases for the administrative API; every query runs inside the caller's transaction. */
@Injectable()
export class PostgresAdminPrivacyRepository {
  async list(
    tx: PoolClient,
    filter: { estado?: PrivacyState; tipo?: PrivacyType },
    limit: number,
    after?: { requestId: string },
  ) {
    await requireAdministrativeRead(tx);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new PersistenceInvariantError('Límite de solicitudes inválido.');
    if (after) {
      const anchor = await tx.query(
        'SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=$1',
        [after.requestId],
      );
      if (!anchor.rowCount)
        throw new PersistenceInvariantError(
          'Posición de solicitudes inválida.',
        );
    }
    const { rows } = await tx.query<PrivacyRequestRow>(
      `${REQUEST} WHERE ($1::text IS NULL OR s.estado=$1) AND ($2::text IS NULL OR s.tipo=$2)
        AND ($3::uuid IS NULL OR (s.recibida_en,s.id) < (SELECT a.recibida_en,a.id FROM criterika.solicitudes_privacidad a WHERE a.id=$3))
       ORDER BY s.recibida_en DESC,s.id DESC LIMIT $4`,
      [
        filter.estado ?? null,
        filter.tipo ?? null,
        after?.requestId ?? null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    return {
      items: await this.hydrate(tx, page),
      nextPosition:
        rows.length > limit ? { requestId: page[page.length - 1]!.id } : null,
    };
  }

  async get(tx: PoolClient, id: string): Promise<PrivacyRequestDetail | null> {
    await requireAdministrativeRead(tx);
    const { rows } = await tx.query<PrivacyRequestRow>(
      `${REQUEST} WHERE s.id=$1`,
      [id],
    );
    if (!rows[0]) return null;
    return (await this.hydrate(tx, rows))[0] ?? null;
  }

  async lock(tx: PoolClient, id: string): Promise<PrivacyRequestRow | null> {
    const { rows } = await tx.query<PrivacyRequestRow>(
      `${REQUEST} WHERE s.id=$1 FOR UPDATE OF s`,
      [id],
    );
    return rows[0] ?? null;
  }

  async detail(tx: PoolClient, id: string): Promise<PrivacyRequestDetail> {
    const { rows } = await tx.query<PrivacyRequestRow>(
      `${REQUEST} WHERE s.id=$1`,
      [id],
    );
    const found = (await this.hydrate(tx, rows))[0];
    if (!found) throw new PersistenceInvariantError('Solicitud inexistente.');
    return found;
  }

  async getExecution(tx: PoolClient, id: string): Promise<ExecutionRow | null> {
    await requireAdministrativeRead(tx);
    const { rows } = await tx.query<ExecutionRow>(
      `${EXECUTION} WHERE e.id=$1`,
      [id],
    );
    return rows[0] ?? null;
  }

  async execution(tx: PoolClient, requestId: string): Promise<ExecutionRow> {
    const { rows } = await tx.query<ExecutionRow>(
      `${EXECUTION} WHERE e.solicitud_id=$1 ORDER BY e.iniciada_en DESC,e.id DESC LIMIT 1`,
      [requestId],
    );
    if (!rows[0]) throw new PersistenceInvariantError('Ejecución inexistente.');
    return rows[0];
  }

  /** Evidence of this case a verification may link: files attached to it. */
  async attachedEvidence(
    tx: PoolClient,
    requestId: string,
    ids: readonly string[],
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM criterika.adjuntos_privacidad
        WHERE solicitud_id=$1 AND archivo_id=ANY($2::uuid[])`,
      [requestId, ids],
    );
    return rows[0]!.n;
  }

  async recordVerification(
    tx: PoolClient,
    input: {
      requestId: string;
      resultado: 'VERIFICADA' | 'REQUIERE_EVIDENCIA' | 'NO_ACREDITADA';
      motivo: string;
      evidence: readonly string[];
      at: Date;
    },
  ): Promise<void> {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO criterika.verificaciones_identidad_privacidad(solicitud_id,resultado,motivo_privado,evaluada_en)
       VALUES($1,$2,$3,$4) RETURNING id`,
      [input.requestId, input.resultado, input.motivo, input.at],
    );
    for (const file of input.evidence)
      await tx.query(
        'INSERT INTO criterika.verificacion_adjuntos(verificacion_id,solicitud_id,archivo_id) VALUES($1,$2,$3)',
        [rows[0]!.id, input.requestId, file],
      );
    const verified = input.resultado === 'VERIFICADA';
    await tx.query(
      `UPDATE criterika.solicitudes_privacidad
          SET estado=$2,identidad_verificada_en=CASE WHEN $3 THEN $4::timestamptz ELSE NULL END,version=version+1
        WHERE id=$1`,
      [
        input.requestId,
        verified ? 'EN_REVISION' : 'VERIFICANDO_IDENTIDAD',
        verified,
        input.at,
      ],
    );
  }

  async addMessage(
    tx: PoolClient,
    requestId: string,
    message: string,
  ): Promise<MessageRow> {
    const { rows } = await tx.query<MessageRow>(
      `INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado)
       VALUES($1,'ADMINISTRADOR',$2)
       RETURNING id,solicitud_id AS "solicitudId",creada_en AS "creadaEn",mensaje_privado AS mensaje`,
      [requestId, message],
    );
    await tx.query(
      'UPDATE criterika.solicitudes_privacidad SET version=version+1 WHERE id=$1',
      [requestId],
    );
    return rows[0]!;
  }

  async extensionExists(
    tx: PoolClient,
    requestId: string,
    phase: 'RESPUESTA' | 'EJECUCION',
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      'SELECT 1 FROM criterika.ampliaciones_privacidad WHERE solicitud_id=$1 AND fase=$2',
      [requestId, phase],
    );
    return rowCount === 1;
  }

  async addExtension(
    tx: PoolClient,
    input: {
      requestId: string;
      phase: 'RESPUESTA' | 'EJECUCION';
      previous: Date;
      next: Date;
      motivo: string;
      at: Date;
    },
  ): Promise<string> {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO criterika.ampliaciones_privacidad(solicitud_id,fase,vencimiento_anterior,vencimiento_nuevo,motivo,registrada_en)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [
        input.requestId,
        input.phase,
        input.previous,
        input.next,
        input.motivo,
        input.at,
      ],
    );
    const column =
      input.phase === 'RESPUESTA'
        ? 'limite_respuesta_en'
        : 'limite_ejecucion_en';
    await tx.query(
      `UPDATE criterika.solicitudes_privacidad SET ${column}=$2,version=version+1 WHERE id=$1`,
      [input.requestId, input.next],
    );
    return rows[0]!.id;
  }

  /** Whether another account already holds the address (normalized form). */
  async emailInUse(
    tx: PoolClient,
    email: string,
    ownerId: string | null,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      'SELECT 1 FROM criterika.cuentas WHERE correo_normalizado=$1 AND id IS DISTINCT FROM $2',
      [email, ownerId],
    );
    return (rowCount ?? 0) > 0;
  }

  async knownPurposes(tx: PoolClient, requestId: string): Promise<string[]> {
    const { rows } = await tx.query<{ finalidad_codigo: string }>(
      'SELECT finalidad_codigo FROM criterika.solicitud_finalidades WHERE solicitud_id=$1 ORDER BY 1',
      [requestId],
    );
    return rows.map((row) => row.finalidad_codigo);
  }

  async saveResolution(
    tx: PoolClient,
    input: {
      requestId: string;
      resultado: 'PROCEDENTE' | 'PARCIAL' | 'IMPROCEDENTE';
      motivo: string;
      fundamento: string;
      corrections: readonly { campo: string; valor: string }[];
      purposes: readonly string[];
      kept: readonly string[];
      until: Date | null;
      at: Date;
    },
  ): Promise<string> {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO criterika.resoluciones_privacidad(solicitud_id,resultado,motivo_privado,fundamento,rectificaciones_aprobadas,datos_conservados,bloqueo_hasta,resuelta_en)
       VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8) RETURNING id`,
      [
        input.requestId,
        input.resultado,
        input.motivo,
        input.fundamento,
        JSON.stringify(input.corrections),
        JSON.stringify(input.kept),
        input.until,
        input.at,
      ],
    );
    for (const purpose of input.purposes)
      await tx.query(
        'INSERT INTO criterika.resolucion_finalidades(resolucion_id,finalidad_codigo) VALUES($1,$2)',
        [rows[0]!.id, purpose],
      );
    await tx.query(
      "UPDATE criterika.solicitudes_privacidad SET estado='RESUELTA',version=version+1 WHERE id=$1",
      [input.requestId],
    );
    return rows[0]!.id;
  }

  async resolutionOf(
    tx: PoolClient,
    requestId: string,
  ): Promise<ResolutionRow | null> {
    const { rows } = await tx.query<ResolutionRow>(
      `SELECT r.id,r.solicitud_id AS "solicitudId",r.resultado,r.motivo_privado AS motivo,r.fundamento,
              r.rectificaciones_aprobadas AS rectificaciones,r.datos_conservados AS "datosConservados",
              r.bloqueo_hasta AS "bloqueoHasta",
              ARRAY(SELECT f.finalidad_codigo FROM criterika.resolucion_finalidades f WHERE f.resolucion_id=r.id ORDER BY 1) AS purposes
         FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=$1`,
      [requestId],
    );
    return rows[0] ?? null;
  }

  private async hydrate(
    tx: PoolClient,
    rows: PrivacyRequestRow[],
  ): Promise<PrivacyRequestDetail[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const [resolutions, messages, executions, evidence, purposes, notices] =
      await Promise.all([
        tx.query<ResolutionRow>(
          `SELECT r.id,r.solicitud_id AS "solicitudId",r.resultado,r.motivo_privado AS motivo,r.fundamento,
                  r.rectificaciones_aprobadas AS rectificaciones,r.datos_conservados AS "datosConservados",
                  r.bloqueo_hasta AS "bloqueoHasta",
                  ARRAY(SELECT f.finalidad_codigo FROM criterika.resolucion_finalidades f WHERE f.resolucion_id=r.id ORDER BY 1) AS purposes
             FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=ANY($1::uuid[])`,
          [ids],
        ),
        tx.query<MessageRow>(
          `SELECT id,solicitud_id AS "solicitudId",creada_en AS "creadaEn",mensaje_privado AS mensaje
             FROM criterika.comunicaciones_privacidad WHERE solicitud_id=ANY($1::uuid[]) ORDER BY creada_en,id`,
          [ids],
        ),
        tx.query<ExecutionRow>(
          `${EXECUTION} WHERE e.solicitud_id=ANY($1::uuid[]) ORDER BY e.iniciada_en,e.id`,
          [ids],
        ),
        tx.query<{ solicitud_id: string; archivo_id: string }>(
          `SELECT solicitud_id,archivo_id FROM criterika.adjuntos_privacidad
            WHERE solicitud_id=ANY($1::uuid[]) ORDER BY aportado_en,archivo_id`,
          [ids],
        ),
        tx.query<{ solicitud_id: string; finalidad_codigo: string }>(
          `SELECT solicitud_id,finalidad_codigo FROM criterika.solicitud_finalidades
            WHERE solicitud_id=ANY($1::uuid[]) ORDER BY finalidad_codigo`,
          [ids],
        ),
        tx.query<NoticeRow>(
          `SELECT solicitud_id AS "solicitudId",id,tipo,estado_envio AS estado,intentos,creado_en AS "creadoEn",
                  aceptado_smtp_en AS "aceptadoSmtpEn",codigo_error AS "codigoError"
             FROM control_sql.avisos_privacidad WHERE solicitud_id=ANY($1::uuid[]) ORDER BY creado_en,id`,
          [ids],
        ),
      ]);
    return rows.map((row) => ({
      row,
      resolution:
        resolutions.rows.find((item) => item.solicitudId === row.id) ?? null,
      messages: messages.rows.filter((item) => item.solicitudId === row.id),
      executions: executions.rows.filter((item) => item.solicitudId === row.id),
      evidence: evidence.rows
        .filter((item) => item.solicitud_id === row.id)
        .map((item) => item.archivo_id),
      requestedPurposes: purposes.rows
        .filter((item) => item.solicitud_id === row.id)
        .map((item) => item.finalidad_codigo),
      notices: notices.rows.filter((item) => item.solicitudId === row.id),
    }));
  }
}
