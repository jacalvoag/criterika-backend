import type { PurgeCycleResult } from './temporary-data-purge.service.js';

/**
 * Categories that `DEPURACION` must cover for an integral success but that no
 * process purges yet (retention undecided, blocked, or not implemented).
 * Remove an entry only in the change that actually purges it. While this list
 * is not empty the task can never be reported as `OK`.
 */
export const UNCOVERED_CATEGORIES: readonly string[] = [];
// The temporary-data subcycle is not the integral coordinator and cannot claim global coverage.
export const CORE_UNCOVERED_CATEGORIES = [
  'INTEGRAL_COORDINATOR_REQUIRED',
] as const;

export interface TaskOutcome {
  estado: 'OK' | 'PENDIENTE' | 'ERROR';
  /** Known rows still waiting in covered categories; never personal data. */
  pendientes: number;
  /** Sanitized code, only for `ERROR`. */
  codigoError: string | null;
}

/**
 * `OK` means an integral run: nothing failed, nothing was cut short, nothing
 * is blocked or skipped, and no category is left uncovered.
 */
export function evaluateDepuracion(
  result: PurgeCycleResult,
  uncovered: readonly string[] = UNCOVERED_CATEGORIES,
): TaskOutcome {
  const pendientes = result.sessionsBlocked + result.skipped;
  const [failure] = result.failures;
  if (failure) return { estado: 'ERROR', pendientes, codigoError: failure };
  const incomplete = result.partial || pendientes > 0 || uncovered.length > 0;
  return {
    estado: incomplete ? 'PENDIENTE' : 'OK',
    pendientes,
    codigoError: null,
  };
}
