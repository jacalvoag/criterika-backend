import type { PoolClient } from 'pg';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { SnapshotRead } from '../security/admin-snapshot-reader.js';
import type {
  AdminIdentityRecord,
  DashboardRecord,
  SanctionRecord,
} from './repositories/admin-overview.repository.js';

/** AdminIdentity of the contract. */
export interface AdminIdentityView {
  id: string;
  nombre: string;
  rol: 'ADMINISTRADOR';
}
/** Sanction of the contract, as it appears in the dashboard. */
export interface SanctionView {
  id: string;
  jugadorId: string;
  tipo: 'TEMPORAL' | 'BLOQUEO';
  motivo: string;
  administradorId: string;
  inicio: string;
  venceEn: string | null;
  levantadaEn: string | null;
  vigente: boolean;
  version: number;
}
/** Dashboard of the contract: exactly these fields. */
export interface DashboardView {
  jugadores: number;
  unidadesPublicadas: number;
  nivelesPublicados: number;
  sancionesVigentes: number;
  suspensionesPorVencer: SanctionView[];
  casosPendientes: number;
  solicitudesPrivacidadPendientes: number;
  generadoEn: string;
}

export type AdminOverviewResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'rejected'; code: 'AUTHENTICATION_REQUIRED' };

export interface AdminOverviewDependencies {
  reader: {
    read<T>(
      admin: VerifiedAdmin,
      requestId: string,
      work: (tx: PoolClient, at: Date) => Promise<T>,
    ): Promise<SnapshotRead<T>>;
  };
  overview: {
    identity(
      tx: PoolClient,
      accountId: string,
    ): Promise<AdminIdentityRecord | null>;
    dashboard(tx: PoolClient, at: Date): Promise<DashboardRecord>;
  };
}

export function projectSanction(record: SanctionRecord): SanctionView {
  return {
    id: record.id,
    jugadorId: record.jugadorId,
    tipo: record.tipo,
    motivo: record.motivo,
    administradorId: record.administradorId,
    inicio: record.inicio.toISOString(),
    venceEn: record.venceEn ? record.venceEn.toISOString() : null,
    levantadaEn: record.levantadaEn ? record.levantadaEn.toISOString() : null,
    // Only sanctions in force are selected for the dashboard.
    vigente: true,
    version: record.version,
  };
}

/**
 * GET /admin/me and GET /admin/dashboard. The identity is always the one of
 * the verified session; nothing the client sends selects an administrator.
 * Both reads run in one administrative snapshot (see AdminSnapshotReader).
 */
export class AdminOverviewService {
  constructor(private readonly d: AdminOverviewDependencies) {}

  async identity(
    admin: VerifiedAdmin,
    requestId: string,
  ): Promise<AdminOverviewResult<AdminIdentityView>> {
    const read = await this.d.reader.read(admin, requestId, (tx) =>
      this.d.overview.identity(tx, admin.accountId),
    );
    if (!read.authorized || !read.value)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    return {
      kind: 'ok',
      value: {
        id: read.value.id,
        nombre: read.value.nombre,
        rol: 'ADMINISTRADOR',
      },
    };
  }

  async dashboard(
    admin: VerifiedAdmin,
    requestId: string,
  ): Promise<AdminOverviewResult<DashboardView>> {
    const read = await this.d.reader.read(admin, requestId, async (tx, at) => ({
      at,
      record: await this.d.overview.dashboard(tx, at),
    }));
    if (!read.authorized)
      return { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };
    const { at, record } = read.value;
    return {
      kind: 'ok',
      value: {
        jugadores: record.jugadores,
        unidadesPublicadas: record.unidadesPublicadas,
        nivelesPublicados: record.nivelesPublicados,
        sancionesVigentes: record.sancionesVigentes,
        suspensionesPorVencer:
          record.suspensionesPorVencer.map(projectSanction),
        casosPendientes: record.casosPendientes,
        solicitudesPrivacidadPendientes: record.solicitudesPrivacidadPendientes,
        generadoEn: at.toISOString(),
      },
    };
  }
}
