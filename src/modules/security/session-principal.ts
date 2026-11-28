/** Identity of any authenticated session, whatever its role. */
export interface VerifiedSession {
  readonly accountId: string;
  readonly sessionId: string;
  readonly actor: {
    readonly tipo: 'JUGADOR' | 'ADMINISTRADOR';
    readonly actorId: string;
  };
  readonly identityConfirmedAt: Date | null;
}

const SESSION = Symbol('criterika.verifiedSession');
type SessionRequest = { [SESSION]?: VerifiedSession };

/** Each authentication guard publishes the verified session here; routes read it, never the headers. */
export function setSession(request: unknown, session: VerifiedSession): void {
  (request as SessionRequest)[SESSION] = session;
}

export function sessionFrom(request: unknown): VerifiedSession | null {
  return (request as SessionRequest | null)?.[SESSION] ?? null;
}
