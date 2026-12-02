import type { PoolClient } from 'pg';
import { admitPrivacyCase } from '../../../operations/privacy/privacy-cases.js';
import type { PrivacyRequestInput } from '../player-privacy-input.js';
import { INTERNAL_FIELD } from './player-privacy.repository.js';

export const EXTERNAL_RECEIPT_MESSAGE =
  'Solicitud recibida. El plazo de respuesta corre desde hoy. Consulta su estado con este correo verificado; verificar el correo no acredita por sí solo tu identidad ni tu representación.';

/** Minimal external state per case state; no profile or case details. */
const STATUS_MESSAGES: Record<string, string> = {
  RECIBIDA: 'Solicitud recibida; pendiente de revisión.',
  VERIFICANDO_IDENTIDAD:
    'Necesitamos acreditar tu identidad o representación antes de continuar.',
  EN_REVISION: 'Solicitud en revisión.',
  RESUELTA: 'Solicitud resuelta; recibirás la respuesta por el canal indicado.',
  EN_EJECUCION: 'Resolución en ejecución.',
  COMPLETADA: 'Solicitud concluida.',
};
const FALLBACK_MESSAGE = 'Solicitud en trámite.';

/** PrivacyStatus of the contract. */
export interface PrivacyStatusView {
  id: string;
  folio: string;
  tipo: string;
  estado: string;
  creadaEn: string;
  limiteRespuestaEn: string;
  limiteEjecucionEn: string | null;
  mensaje: string;
}
export interface ExternalReceiptView {
  id: string;
  folio: string;
  estado: string;
  creadaEn: string;
  limiteRespuestaEn: string;
  mensaje: string;
}
interface StatusRow {
  id: string;
  folio: string;
  tipo: string;
  estado: string;
  recibida_en: Date;
  limite_respuesta_en: Date;
  limite_ejecucion_en: Date | null;
}

const STATUS_SELECT = `SELECT s.id,s.folio,s.tipo,s.estado,s.recibida_en,s.limite_respuesta_en,s.limite_ejecucion_en
  FROM criterika.solicitudes_privacidad s`;
/** Every case notified to the verified address, whichever channel created it. */
const BY_ADDRESS = 'lower(s.correo_notificaciones)=$1';

const project = (row: StatusRow): PrivacyStatusView => ({
  id: row.id,
  folio: row.folio,
  tipo: row.tipo,
  estado: row.estado,
  creadaEn: row.recibida_en.toISOString(),
  limiteRespuestaEn: row.limite_respuesta_en.toISOString(),
  limiteEjecucionEn: row.limite_ejecucion_en?.toISOString() ?? null,
  mensaje: STATUS_MESSAGES[row.estado] ?? FALLBACK_MESSAGE,
});

/**
 * Cases of the external channel, scoped by the address of the intake
 * credential. A case of another address reads as absent.
 */
export class PostgresExternalPrivacyRepository {
  /**
   * The anchor is resolved inside the same read and address: null when it
   * does not exist or belongs to another address, without telling the two
   * apart, so a foreign or invented cursor never reads as an empty page.
   */
  async listByAddress(
    tx: PoolClient,
    email: string,
    limit: number,
    afterId?: string,
  ): Promise<{ items: PrivacyStatusView[]; nextId: string | null } | null> {
    if (afterId !== undefined) {
      const anchor = await tx.query(
        'SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=$1 AND lower(correo_notificaciones)=$2',
        [afterId, email],
      );
      if (anchor.rowCount === 0) return null;
    }
    const { rows } = await tx.query<StatusRow>(
      `${STATUS_SELECT} WHERE ${BY_ADDRESS}
        AND ($3::uuid IS NULL OR (s.recibida_en,s.id) < (
          SELECT a.recibida_en,a.id FROM criterika.solicitudes_privacidad a
          WHERE a.id=$3 AND lower(a.correo_notificaciones)=$1))
       ORDER BY s.recibida_en DESC,s.id DESC LIMIT $2`,
      [email, limit + 1, afterId ?? null],
    );
    const items = rows.slice(0, limit).map(project);
    return {
      items,
      nextId: rows.length > limit ? items[items.length - 1].id : null,
    };
  }

  async findByAddress(
    tx: PoolClient,
    email: string,
    id: string,
  ): Promise<PrivacyStatusView | null> {
    const { rows } = await tx.query<StatusRow>(
      `${STATUS_SELECT} WHERE ${BY_ADDRESS} AND s.id=$2`,
      [email, id],
    );
    return rows[0] ? project(rows[0]) : null;
  }

  /**
   * Under the address lock of the intake channel, so two concurrent total
   * cancellations of the same address cannot both pass the pending check.
   */
  async createExternal(
    tx: PoolClient,
    requester: { name: string; email: string },
    input: PrivacyRequestInput,
    at: Date,
  ): Promise<
    | { ok: true; receipt: ExternalReceiptView }
    | { ok: false; reason: 'UNKNOWN_PURPOSE' | 'EQUIVALENT_PENDING' }
  > {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'criterika:privacy-intake:' + requester.email,
    ]);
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
        `SELECT 1 FROM criterika.solicitudes_privacidad s WHERE ${BY_ADDRESS}
         AND s.tipo='CANCELACION' AND s.alcance='TODOS_MIS_DATOS' AND s.estado<>'COMPLETADA'`,
        [requester.email],
      );
      if (rowCount) return { ok: false, reason: 'EQUIVALENT_PENDING' };
    }
    const admitted = await admitPrivacyCase(
      tx,
      {
        requester,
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
    if (!admitted) throw new Error('Admisión externa sin expediente.');
    const status = await this.findByAddress(tx, requester.email, admitted.id);
    if (!status) throw new Error('Admisión externa sin expediente.');
    return {
      ok: true,
      receipt: {
        id: status.id,
        folio: status.folio,
        estado: status.estado,
        creadaEn: status.creadaEn,
        limiteRespuestaEn: status.limiteRespuestaEn,
        mensaje: EXTERNAL_RECEIPT_MESSAGE,
      },
    };
  }
}
