import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../../database/administrative-read.js';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import type {
  AcceptancePosition,
  LegalAcceptanceSnapshot,
  PostgresLegalAcceptanceRepository,
} from '../../legal/repositories/legal-acceptance.repository.js';

export interface AcceptedDocument {
  id: string;
  version: string;
  publicadoEn: string;
  sha256: string;
}
export interface AdminLegalAcceptance extends Omit<
  LegalAcceptanceSnapshot,
  'aceptadaEn'
> {
  aceptadaEn: string;
  terminos: AcceptedDocument;
  aviso: AcceptedDocument;
  finalidades: { codigo: string; descripcion: string }[];
}

/** Enrich the existing history with the published versions it actually references. */
export class PostgresAdminLegalAcceptanceRepository {
  constructor(
    private readonly originals: Pick<
      PostgresLegalAcceptanceRepository,
      'listOwned'
    >,
  ) {}

  async playerExists(tx: PoolClient, playerId: string): Promise<boolean> {
    await requireAdministrativeRead(tx);
    const { rowCount } = await tx.query(
      "SELECT id FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR'",
      [playerId],
    );
    return rowCount === 1;
  }

  async list(
    tx: PoolClient,
    playerId: string,
    limit: number,
    after?: AcceptancePosition,
  ) {
    await requireAdministrativeRead(tx);
    const page = await this.originals.listOwned(tx, playerId, limit, after);
    if (!page.items.length)
      return { items: [], nextPosition: page.nextPosition };
    const documentIds = [
      ...new Set(
        page.items.flatMap((a) => [a.terminosVersionId, a.avisoVersionId]),
      ),
    ];
    const { rows: documents } = await tx.query<{
      id: string;
      version: string;
      publicadoEn: Date;
      sha256: string;
    }>(
      `SELECT id,etiqueta_version AS version,publicada_en AS "publicadoEn",encode(sha256,'hex') AS sha256
      FROM criterika.versiones_documentos_legales WHERE id=ANY($1::uuid[]) AND publicada_en IS NOT NULL`,
      [documentIds],
    );
    const { rows: purposes } = await tx.query<{
      aceptacionId: string;
      codigo: string;
      descripcion: string;
    }>(
      `SELECT f.aceptacion_id AS "aceptacionId",f.finalidad_codigo AS codigo,d.descripcion_presentada AS descripcion
      FROM criterika.aceptacion_finalidades f
      JOIN criterika.documento_finalidades d ON d.documento_version_id=f.aviso_version_id AND d.finalidad_codigo=f.finalidad_codigo
      WHERE f.aceptacion_id=ANY($1::uuid[]) ORDER BY f.finalidad_codigo COLLATE "C"`,
      [page.items.map((a) => a.id)],
    );
    const byId = new Map(
      documents.map((d) => [
        d.id,
        {
          id: d.id,
          version: d.version,
          publicadoEn: d.publicadoEn.toISOString(),
          sha256: d.sha256,
        },
      ]),
    );
    const items: AdminLegalAcceptance[] = page.items.map((a) => {
      const terminos = byId.get(a.terminosVersionId),
        aviso = byId.get(a.avisoVersionId);
      if (!terminos || !aviso)
        throw new PersistenceInvariantError('Versión aceptada no disponible.');
      return {
        id: a.id,
        usuarioId: a.usuarioId,
        aceptadaEn: a.aceptadaEn.toISOString(),
        ip: a.ip,
        terminosVersionId: a.terminosVersionId,
        avisoVersionId: a.avisoVersionId,
        aceptaTerminos: a.aceptaTerminos,
        reconoceAvisoPresentado: a.reconoceAvisoPresentado,
        consienteFinalidadesIds: a.consienteFinalidadesIds,
        terminos,
        aviso,
        finalidades: purposes
          .filter((p) => p.aceptacionId === a.id)
          .map((p) => ({ codigo: p.codigo, descripcion: p.descripcion })),
      };
    });
    return { items, nextPosition: page.nextPosition };
  }
}
