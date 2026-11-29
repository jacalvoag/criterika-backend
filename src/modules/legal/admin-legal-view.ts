import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { AdminLegalDocumentSnapshot } from './repositories/legal-document.types.js';

/** AdminLegalDocument of the contract: exactly these fields. */
export interface AdminLegalDocumentView {
  id: string;
  tipo: AdminLegalDocumentSnapshot['tipo'];
  version: string;
  contenidoMarkdown: string;
  tipoCambio: AdminLegalDocumentSnapshot['tipoCambio'];
  finalidades: { id: string; descripcion: string; necesaria: true }[];
  publicadoEn: string | null;
  sha256: string | null;
  versionRecurso: number;
}

/** The version crosses JSON as a number, so it must be exact: no silent rounding of a bigint. */
export function exactResourceVersion(version: bigint): number {
  if (version < 1n || version > BigInt(Number.MAX_SAFE_INTEGER))
    throw new PersistenceInvariantError(
      'Versión del documento legal fuera del rango representable.',
    );
  return Number(version);
}

/** Strong ETag of the contract: "v<version>". */
export function legalDocumentEtag(versionRecurso: number): string {
  return `"v${versionRecurso}"`;
}

function instant(value: Date | null): string | null {
  if (value === null) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime()))
    throw new PersistenceInvariantError('Fecha de publicación inválida.');
  return value.toISOString();
}

/**
 * Copies field by field: requiereAceptacion and vigente stay internal, and the
 * Markdown, the descriptions and the hash are returned as stored (no trimming,
 * normalization or recomputation). A draft keeps publicadoEn and sha256 null.
 */
export function projectAdminLegalDocument(
  document: AdminLegalDocumentSnapshot,
): AdminLegalDocumentView {
  return {
    id: document.id,
    tipo: document.tipo,
    version: document.version,
    contenidoMarkdown: document.contenidoMarkdown,
    tipoCambio: document.tipoCambio,
    finalidades: document.finalidades.map((purpose) => ({
      id: purpose.id,
      descripcion: purpose.descripcion,
      necesaria: purpose.necesaria,
    })),
    publicadoEn: instant(document.publicadoEn),
    sha256: document.sha256,
    versionRecurso: exactResourceVersion(document.versionRecurso),
  };
}
