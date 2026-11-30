import type { PlayerStateFacts } from './repositories/admin-player.repository.js';
import {
  resolveAccountStatus,
  type AccountStatus,
} from './player-account-access.js';

/**
 * The real classifier of the administrative player list: the same priority
 * the player's own profile uses, applied to the facts the list query reads.
 * A situation the contract does not know is a server inconsistency.
 */
export function classifyPlayerState(facts: PlayerStateFacts): AccountStatus {
  if (
    facts.situacionOperativa !== 'HABILITADA' &&
    facts.situacionOperativa !== 'CANCELACION_EN_PROCESO'
  )
    throw new Error('Situación operativa de cuenta inválida.');
  return resolveAccountStatus({
    situacionOperativa: facts.situacionOperativa,
    sanciones: [
      ...(facts.bloqueo ? [{ tipo: 'BLOQUEO' as const }] : []),
      ...(facts.sancionTemporal ? [{ tipo: 'TEMPORAL' as const }] : []),
    ],
    finalidadesRestringidas: facts.privacidad ? ['restringida'] : [],
  }).estado;
}
