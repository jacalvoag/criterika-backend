import { PersistenceInvariantError } from '../../database/persistence-values.js';
import type { AdminTermSnapshot } from './repositories/admin-term-read.repository.js';

/** The contract's AdminTerm. */
export interface AdminTermView {
  id: string;
  nombre: string;
  categoria: string;
  definicion: string;
  ejemplo: string;
  fuenteUrl: string | null;
  estado: 'BORRADOR' | 'PUBLICADO' | 'DESHABILITADO';
  version: number;
  tieneCambiosSinPublicar: boolean;
}

/** Strong ETag of the contract: "v<version>". */
export const termEtag = (version: number) => `"v${version}"`;

/** A version that cannot be a JSON number is an invariant failure, never a rounded value. */
export function projectAdminTerm(term: AdminTermSnapshot): AdminTermView {
  if (term.version > BigInt(Number.MAX_SAFE_INTEGER))
    throw new PersistenceInvariantError('Versión de término no representable.');
  return {
    id: term.id,
    nombre: term.nombre,
    categoria: term.categoria,
    definicion: term.definicion,
    ejemplo: term.ejemplo,
    fuenteUrl: term.fuenteUrl ?? null,
    estado: term.estado,
    version: Number(term.version),
    tieneCambiosSinPublicar: term.tieneCambiosSinPublicar,
  };
}
