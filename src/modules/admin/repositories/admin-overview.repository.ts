import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../../database/administrative-read.js';
import {
  PersistenceInvariantError,
  safeInteger,
} from '../../../database/persistence-values.js';

/** Largest number of upcoming suspensions the contract allows in the dashboard. */
export const DASHBOARD_SUSPENSION_LIMIT = 100;
/** A suspension is "about to expire" when it ends within this window. */
export const DASHBOARD_EXPIRY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface AdminIdentityRecord {
  id: string;
  nombre: string;
}

export interface SanctionRecord {
  id: string;
  jugadorId: string;
  tipo: 'TEMPORAL' | 'BLOQUEO';
  motivo: string;
  administradorId: string;
  inicio: Date;
  venceEn: Date | null;
  levantadaEn: Date | null;
  version: number;
}

export interface DashboardRecord {
  jugadores: number;
  unidadesPublicadas: number;
  nivelesPublicados: number;
  sancionesVigentes: number;
  casosPendientes: number;
  solicitudesPrivacidadPendientes: number;
  suspensionesPorVencer: SanctionRecord[];
}

/**
 * A sanction is in force at `at` when it has started, was not lifted, and a
 * temporary one has not ended. Same rule as the player state classifier.
 */
const IN_FORCE = `s.inicio<=$1 AND (s.levantada_en IS NULL OR s.levantada_en>$1)
  AND (s.tipo='BLOQUEO' OR s.vence_en>$1)`;

@Injectable()
export class PostgresAdminOverviewRepository {
  /** The administrator's own account row; null when it is not an enabled administrator. */
  async identity(
    tx: PoolClient,
    accountId: string,
  ): Promise<AdminIdentityRecord | null> {
    await requireAdministrativeRead(tx);
    const { rows } = await tx.query<AdminIdentityRecord>(
      `SELECT id,nombre FROM criterika.cuentas
       WHERE id=$1 AND rol='ADMINISTRADOR' AND situacion_operativa='HABILITADA'`,
      [accountId],
    );
    return rows[0] ?? null;
  }

  /**
   * Aggregate counters and the next suspensions to expire, all evaluated at
   * `at` inside the caller's snapshot. Only counters and sanction rows are
   * read: no personal data of players and no full scan of their accounts into
   * memory.
   */
  async dashboard(tx: PoolClient, at: Date): Promise<DashboardRecord> {
    await requireAdministrativeRead(tx);
    const counters = await tx.query<Record<string, string>>(
      `SELECT
         (SELECT count(*) FROM criterika.cuentas WHERE rol='JUGADOR')::text AS jugadores,
         (SELECT count(*) FROM criterika.unidades WHERE estado='PUBLICADO')::text AS "unidadesPublicadas",
         (SELECT count(*) FROM criterika.niveles WHERE estado='PUBLICADO')::text AS "nivelesPublicados",
         (SELECT count(*) FROM criterika.sanciones s WHERE ${IN_FORCE})::text AS "sancionesVigentes",
         (SELECT count(*) FROM criterika.casos_revision WHERE estado='PENDIENTE')::text AS "casosPendientes",
         (SELECT count(*) FROM criterika.solicitudes_privacidad WHERE estado<>'COMPLETADA')::text AS "solicitudesPrivacidadPendientes"`,
      [at],
    );
    const row = counters.rows[0];
    if (!row) throw new PersistenceInvariantError();
    const upcoming = await tx.query<{
      id: string;
      jugadorId: string;
      tipo: 'TEMPORAL' | 'BLOQUEO';
      motivo: string;
      administradorId: string;
      inicio: Date;
      venceEn: Date | null;
      levantadaEn: Date | null;
      version: string;
    }>(
      `SELECT s.id,s.jugador_id AS "jugadorId",s.tipo,s.motivo,
         s.administrador_id AS "administradorId",s.inicio,s.vence_en AS "venceEn",
         s.levantada_en AS "levantadaEn",s.version::text AS version
       FROM criterika.sanciones s
       WHERE ${IN_FORCE} AND s.tipo='TEMPORAL' AND s.vence_en<=$2
       ORDER BY s.vence_en,s.id LIMIT $3`,
      [
        at,
        new Date(at.getTime() + DASHBOARD_EXPIRY_WINDOW_MS),
        DASHBOARD_SUSPENSION_LIMIT,
      ],
    );
    return {
      jugadores: safeInteger(row.jugadores),
      unidadesPublicadas: safeInteger(row.unidadesPublicadas),
      nivelesPublicados: safeInteger(row.nivelesPublicados),
      sancionesVigentes: safeInteger(row.sancionesVigentes),
      casosPendientes: safeInteger(row.casosPendientes),
      solicitudesPrivacidadPendientes: safeInteger(
        row.solicitudesPrivacidadPendientes,
      ),
      suspensionesPorVencer: upcoming.rows.map((s) => ({
        ...s,
        version: safeInteger(s.version),
      })),
    };
  }
}
