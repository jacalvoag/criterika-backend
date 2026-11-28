/** Contract AccountStatus, ordered by effective-state priority. */
export const ACCOUNT_STATUS_PRIORITY = [
  'CANCELACION_EN_PROCESO',
  'BLOQUEADA',
  'SUSPENDIDA',
  'RESTRINGIDA',
  'ACTIVA',
] as const;
export type AccountStatus = (typeof ACCOUNT_STATUS_PRIORITY)[number];
export type AccountRestriction = 'PRIVACIDAD' | 'EDAD_NO_ADMITIDA';

/** Player operations whose account permission this capability decides. */
export type PlayerOperation = 'NEW_ATTEMPT' | 'ONGOING_ATTEMPT' | 'PURCHASE';

export interface AccountAccessFacts {
  situacionOperativa: 'HABILITADA' | 'CANCELACION_EN_PROCESO';
  sanciones: readonly { tipo: 'TEMPORAL' | 'BLOQUEO' }[];
  finalidadesRestringidas: readonly string[];
}

export interface EffectiveAccountStatus {
  estado: AccountStatus;
  restricciones: AccountRestriction[];
}

/**
 * Applies the contract priority. EDAD_NO_ADMITIDA is never produced: the facts
 * available to accounts do not identify it yet (open question for Uzzi).
 */
export function resolveAccountStatus(
  facts: AccountAccessFacts,
): EffectiveAccountStatus {
  const restricciones: AccountRestriction[] =
    facts.finalidadesRestringidas.length > 0 ? ['PRIVACIDAD'] : [];
  const holds: Record<AccountStatus, boolean> = {
    CANCELACION_EN_PROCESO:
      facts.situacionOperativa === 'CANCELACION_EN_PROCESO',
    BLOQUEADA: facts.sanciones.some((s) => s.tipo === 'BLOQUEO'),
    SUSPENDIDA: facts.sanciones.some((s) => s.tipo === 'TEMPORAL'),
    RESTRINGIDA: restricciones.length > 0,
    ACTIVA: true,
  };
  const estado = ACCOUNT_STATUS_PRIORITY.find((status) => holds[status])!;
  return { estado, restricciones };
}

export type AccountAccessDecision =
  | { ok: true; estado: 'ACTIVA' }
  | {
      ok: false;
      reason: 'ACCOUNT_RESTRICTED';
      estado: Exclude<AccountStatus, 'ACTIVA'>;
    };

/**
 * PLAY and SPEND_GEMS require an ACTIVA player for new attempts, ongoing
 * attempts and purchases. Own queries and privacy channels do not use this.
 */
export function decideAccountAccess(
  status: EffectiveAccountStatus,
  _operation: PlayerOperation,
): AccountAccessDecision {
  return status.estado === 'ACTIVA'
    ? { ok: true, estado: 'ACTIVA' }
    : { ok: false, reason: 'ACCOUNT_RESTRICTED', estado: status.estado };
}
