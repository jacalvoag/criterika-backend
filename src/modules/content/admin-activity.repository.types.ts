import type {
  ActivityContent,
  ActivityCriteria,
} from './admin-activity-content.js';

export interface GenerationRecord {
  id: string;
  actividadId: string;
  tipo: 'SOPA_LETRAS' | 'CRUCIGRAMA';
  distribucion: unknown;
  generadaEn: Date;
  aprobada: boolean;
  /** SHA-256 of what the board depends on; compared with the activity's current one. */
  huella: Buffer;
}

export interface AdminActivityRecord {
  id: string;
  nivelId: string;
  posicion: number;
  tipo: ActivityContent['tipo'];
  instrucciones: string;
  contenido: ActivityContent;
  criterio: ActivityCriteria;
  generacionAprobadaId: string | null;
  /** The approved generation, or else the latest candidate. */
  generacion: GenerationRecord | null;
  version: bigint;
}
