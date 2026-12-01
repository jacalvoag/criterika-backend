import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { admitPrivacyCase } from '../../../operations/privacy/privacy-cases.js';
import type {
  CorrectionField,
  PrivacyRequestInput,
} from '../player-privacy-input.js';

/** Contract field → column applied by PrivacyCases.execute (and P5 for the email). */
export const INTERNAL_FIELD: Record<CorrectionField, string> = {
  NOMBRE: 'nombre',
  APELLIDOS: 'apellidos',
  FECHA_NACIMIENTO: 'fecha_nacimiento',
  CORREO: 'correo',
};
const CONTRACT_FIELD = Object.fromEntries(
  Object.entries(INTERNAL_FIELD).map(([k, v]) => [v, k]),
) as Record<string, CorrectionField>;
/** Days completeCase adds to the closing instant to set the personal data expiry. */
const CLOSED_CASE_RETENTION_DAYS = 30;
export const PRIVACY_RECEIPT_MESSAGE =
  'Solicitud recibida. El plazo de respuesta corre desde hoy; el seguimiento y los mensajes están en esta solicitud.';

export interface PrivacyMessageView {
  id: string;
  creadoEn: string;
  mensaje: string;
}
export interface PrivacyReceiptView {
  id: string;
  folio: string;
  estado: string;
  creadaEn: string;
  limiteRespuestaEn: string;
  mensaje: string;
}
type Correction = { campo: CorrectionField; valor: string };
export interface PrivacyRequestView {
  id: string;
  folio: string;
  tipo: string;
  estado: string;
  alcance: string;
  descripcion: string;
  creadaEn: string;
  limiteRespuestaEn: string;
  limiteEjecucionEn: string | null;
  identidadVerificada: boolean;
  resolucion: {
    resultado: string;
    motivo: string;
    fundamento: string;
    rectificacionesAprobadas: Correction[];
    finalidadesAfectadasIds: string[];
    bloqueoHasta: string | null;
    datosConservados: string[];
  } | null;
  completadaEn: string | null;
  version: number;
  rectificacionesSolicitadas: Correction[];
  finalidadesSolicitadasIds: string[];
  mensajes: PrivacyMessageView[];
}

interface CaseRow {
  id: string;
  folio: string;
  tipo: string;
  estado: string;
  alcance: string;
  descripcion: string;
  recibida_en: Date;
  limite_respuesta_en: Date;
  limite_ejecucion_en: Date | null;
  identidad_verificada_en: Date | null;
  expira_informacion_personal_en: Date | null;
  ejecucion_completada_en: Date | null;
  version: string;
  rectificaciones_solicitadas: { campo: string; valor: string }[];
  finalidades: string[];
  resolucion: {
    resultado: string;
    motivo: string;
    fundamento: string;
    rectificaciones: { campo: string; valor: string }[];
    finalidades: string[];
    bloqueo_hasta: string | null;
    datos_conservados: unknown[];
  } | null;
  mensajes: { id: string; creada_en: string; mensaje: string }[];
}

const iso = (value: Date | string) => new Date(value).toISOString();
const corrections = (items: { campo: string; valor: string }[]): Correction[] =>
  items
    .filter((c) => CONTRACT_FIELD[c.campo])
    .map((c) => ({ campo: CONTRACT_FIELD[c.campo], valor: c.valor }));

/**
 * One case with its purposes, resolution and messages. The owner condition is
 * part of every query, so a guessed ID of another account reads as absent.
 */
const CASE_SELECT = `
SELECT s.id, s.folio, s.tipo, s.estado, s.alcance, s.descripcion, s.recibida_en,
  s.limite_respuesta_en, s.limite_ejecucion_en, s.identidad_verificada_en,
  s.expira_informacion_personal_en, s.version::text, s.rectificaciones_solicitadas,
  (SELECT e.completada_en FROM criterika.ejecuciones_privacidad e WHERE e.solicitud_id=s.id) AS ejecucion_completada_en,
  COALESCE((SELECT array_agg(f.finalidad_codigo ORDER BY f.finalidad_codigo)
    FROM criterika.solicitud_finalidades f WHERE f.solicitud_id=s.id), '{}') AS finalidades,
  (SELECT jsonb_build_object('resultado',r.resultado,'motivo',r.motivo_privado,'fundamento',r.fundamento,
      'rectificaciones',r.rectificaciones_aprobadas,'bloqueo_hasta',r.bloqueo_hasta,
      'datos_conservados',r.datos_conservados,
      'finalidades',COALESCE((SELECT jsonb_agg(rf.finalidad_codigo ORDER BY rf.finalidad_codigo)
        FROM criterika.resolucion_finalidades rf WHERE rf.resolucion_id=r.id),'[]'::jsonb))
    FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id) AS resolucion,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',m.id,'creada_en',m.creada_en,'mensaje',m.mensaje_privado)
      ORDER BY m.creada_en, m.id)
    FROM criterika.comunicaciones_privacidad m WHERE m.solicitud_id=s.id),'[]'::jsonb) AS mensajes
FROM criterika.solicitudes_privacidad s`;

function project(row: CaseRow): PrivacyRequestView {
  const completed =
    row.estado === 'COMPLETADA'
      ? (row.ejecucion_completada_en ??
        (row.expira_informacion_personal_en &&
          new Date(
            row.expira_informacion_personal_en.getTime() -
              CLOSED_CASE_RETENTION_DAYS * 86_400_000,
          )))
      : null;
  return {
    id: row.id,
    folio: row.folio,
    tipo: row.tipo,
    estado: row.estado,
    alcance: row.alcance,
    descripcion: row.descripcion,
    creadaEn: iso(row.recibida_en),
    limiteRespuestaEn: iso(row.limite_respuesta_en),
    limiteEjecucionEn: row.limite_ejecucion_en
      ? iso(row.limite_ejecucion_en)
      : null,
    identidadVerificada: row.identidad_verificada_en !== null,
    resolucion: row.resolucion && {
      resultado: row.resolucion.resultado,
      motivo: row.resolucion.motivo,
      fundamento: row.resolucion.fundamento,
      rectificacionesAprobadas: corrections(row.resolucion.rectificaciones),
      finalidadesAfectadasIds: row.resolucion.finalidades,
      bloqueoHasta: row.resolucion.bloqueo_hasta
        ? iso(row.resolucion.bloqueo_hasta)
        : null,
      datosConservados: row.resolucion.datos_conservados.filter(
        (d): d is string => typeof d === 'string',
      ),
    },
    completadaEn: completed ? iso(completed) : null,
    version: Number(row.version),
    rectificacionesSolicitadas: corrections(row.rectificaciones_solicitadas),
    finalidadesSolicitadasIds: row.finalidades,
    mensajes: row.mensajes.map((m) => ({
      id: m.id,
      creadoEn: iso(m.creada_en),
      mensaje: m.mensaje,
    })),
  };
}

@Injectable()
export class PostgresPlayerPrivacyRepository {
  /**
   * Newest first by reception instant, then ID. The anchor is resolved inside
   * the same read and account: null when it does not exist or belongs to
   * another account, without telling the two apart.
   */
  async listOwned(
    tx: PoolClient,
    accountId: string,
    limit: number,
    afterId?: string,
  ): Promise<{ items: PrivacyRequestView[]; nextId: string | null } | null> {
    if (afterId !== undefined) {
      const anchor = await tx.query(
        'SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=$1 AND titular_cuenta_id=$2',
        [afterId, accountId],
      );
      if (anchor.rowCount === 0) return null;
    }
    const { rows } = await tx.query<CaseRow>(
      `${CASE_SELECT}
      WHERE s.titular_cuenta_id=$1
        AND ($3::uuid IS NULL OR (s.recibida_en,s.id) < (
          SELECT a.recibida_en,a.id FROM criterika.solicitudes_privacidad a
          WHERE a.id=$3 AND a.titular_cuenta_id=$1))
      ORDER BY s.recibida_en DESC, s.id DESC LIMIT $2`,
      [accountId, limit + 1, afterId ?? null],
    );
    const items = rows.slice(0, limit).map(project);
    return {
      items,
      nextId: rows.length > limit ? items[items.length - 1].id : null,
    };
  }

  async findOwned(tx: PoolClient, accountId: string, id: string) {
    const { rows } = await tx.query<CaseRow>(
      `${CASE_SELECT} WHERE s.id=$1 AND s.titular_cuenta_id=$2`,
      [id, accountId],
    );
    return rows[0] ? project(rows[0]) : null;
  }

  /**
   * Called after the account lock. Purposes must be known; an open CANCELACION
   * of all data is not duplicated (the contract sends both to the same erasure
   * service). Admission itself is the shared operation of the privacy domain.
   */
  async createOwned(
    tx: PoolClient,
    accountId: string,
    input: PrivacyRequestInput,
    at: Date,
  ): Promise<
    | { ok: true; receipt: PrivacyReceiptView }
    | { ok: false; reason: 'UNKNOWN_PURPOSE' | 'EQUIVALENT_PENDING' }
  > {
    if (input.purposes.length) {
      const { rows } = await tx.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM criterika.finalidades WHERE codigo=ANY($1::text[])',
        [input.purposes],
      );
      if (rows[0].n !== input.purposes.length)
        return { ok: false, reason: 'UNKNOWN_PURPOSE' };
    }
    if (input.type === 'CANCELACION' && input.scope === 'TODOS_MIS_DATOS') {
      const { rowCount } = await tx.query(
        `SELECT 1 FROM criterika.solicitudes_privacidad WHERE titular_cuenta_id=$1
         AND tipo='CANCELACION' AND alcance='TODOS_MIS_DATOS' AND estado<>'COMPLETADA'`,
        [accountId],
      );
      if (rowCount) return { ok: false, reason: 'EQUIVALENT_PENDING' };
    }
    const admitted = await admitPrivacyCase(
      tx,
      {
        accountId,
        type: input.type,
        scope: input.scope,
        description: input.description,
        rectifications: input.rectifications.map((c) => ({
          campo: INTERNAL_FIELD[c.field],
          valor: c.value,
        })),
        purposes: input.purposes,
      },
      at,
    );
    // The guard and the session check already proved the account exists.
    if (!admitted) throw new Error('Cuenta del titular ausente.');
    const { rows } = await tx.query<{
      folio: string;
      estado: string;
      recibida_en: Date;
      limite_respuesta_en: Date;
    }>(
      'SELECT folio,estado,recibida_en,limite_respuesta_en FROM criterika.solicitudes_privacidad WHERE id=$1',
      [admitted.id],
    );
    return {
      ok: true,
      receipt: {
        id: admitted.id,
        folio: rows[0].folio,
        estado: rows[0].estado,
        creadaEn: iso(rows[0].recibida_en),
        limiteRespuestaEn: iso(rows[0].limite_respuesta_en),
        mensaje: PRIVACY_RECEIPT_MESSAGE,
      },
    };
  }

  /** Locks the own case, so a concurrent closing decides first; closed cases take no messages. */
  async addMessage(
    tx: PoolClient,
    accountId: string,
    id: string,
    message: string,
    at: Date,
  ): Promise<
    | { ok: true; message: PrivacyMessageView }
    | { ok: false; reason: 'NOT_FOUND' | 'CASE_CLOSED' }
  > {
    const { rows } = await tx.query<{ estado: string }>(
      'SELECT estado FROM criterika.solicitudes_privacidad WHERE id=$1 AND titular_cuenta_id=$2 FOR UPDATE',
      [id, accountId],
    );
    if (!rows[0]) return { ok: false, reason: 'NOT_FOUND' };
    if (rows[0].estado === 'COMPLETADA')
      return { ok: false, reason: 'CASE_CLOSED' };
    const inserted = await tx.query<{ id: string; creada_en: Date }>(
      `INSERT INTO criterika.comunicaciones_privacidad(solicitud_id,autor_tipo,mensaje_privado,creada_en)
       VALUES($1,'SOLICITANTE',$2,$3) RETURNING id,creada_en`,
      [id, message, at],
    );
    return {
      ok: true,
      message: {
        id: inserted.rows[0].id,
        creadoEn: iso(inserted.rows[0].creada_en),
        mensaje: message,
      },
    };
  }
}
