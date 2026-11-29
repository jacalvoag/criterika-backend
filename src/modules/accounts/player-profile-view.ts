import type { JsonValue } from '../../database/persistence-values.js';
import { suspensionEnd } from '../auth/player-session-view.js';
import { resolveAccountStatus } from './player-account-access.js';
import type { PlayerAccountStateSnapshot } from './repositories/player-account-state.repository.js';
import type { PlayerProfileSnapshot } from './repositories/player-profile.repository.js';

/** Contract UserProfile: exactly its fields, no credential, token, address or moderation reason. */
export interface UserProfile {
  id: string;
  nombre: string;
  apellidos: string;
  fechaNacimiento: string;
  correo: string;
  avatarMediaId: string | null;
  estado: string;
  suspensionHasta: string | null;
  creadaEn: string;
  version: number;
  [key: string]: JsonValue;
}

/** The version crosses JSON as a number, so it must be exact: no silent rounding of a bigint. */
export function exactVersion(version: bigint): number {
  if (version < 1n || version > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Versión de perfil fuera del rango representable.');
  return Number(version);
}

/** Strong ETag of the contract: "v<version>". */
export function profileEtag(version: number): string {
  if (!Number.isSafeInteger(version) || version < 1)
    throw new RangeError('Versión de perfil inválida.');
  return `"v${version}"`;
}

/**
 * Effective state from the existing rules: the operational situation, active
 * sanctions and restrictions at the server instant. A sanction is not the
 * operational situation of the account, and none of them hides the profile.
 */
export function projectUserProfile(
  profile: PlayerProfileSnapshot,
  state: PlayerAccountStateSnapshot,
): UserProfile {
  const facts = {
    situacionOperativa: profile.situacionOperativa,
    sanciones: state.sanciones,
    finalidadesRestringidas: state.finalidadesRestringidas,
  };
  const status = resolveAccountStatus(facts);
  return {
    id: profile.id,
    nombre: profile.nombre,
    apellidos: profile.apellidos,
    fechaNacimiento: profile.fechaNacimiento,
    correo: profile.correo,
    avatarMediaId: profile.avatarMediaId,
    estado: status.estado,
    suspensionHasta: suspensionEnd(status, facts),
    creadaEn: profile.creadaEn.toISOString(),
    version: exactVersion(profile.version),
  };
}
