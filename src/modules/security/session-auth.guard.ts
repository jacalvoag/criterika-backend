import {
  createParamDecorator,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AdminSessionVerifier } from './admin-session-verifier.js';
import { PlayerAuthenticationRequiredError } from './player-auth.guard.js';
import { PlayerSessionVerifier } from './player-session-verifier.js';
import {
  sessionFrom,
  setSession,
  type VerifiedSession,
} from './session-principal.js';

/**
 * For the routes the contract opens to both roles (logout, reauthentication).
 * Player and administrator tokens carry different audiences, so at most one
 * verifier accepts a given token.
 */
@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    private readonly players: PlayerSessionVerifier,
    private readonly admins: AdminSessionVerifier,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const player = await this.players.verify(request.headers.authorization);
    if (player.ok) {
      setSession(request, player.player);
      return true;
    }
    const admin = await this.admins.verify(request.headers.authorization);
    if (admin.ok) {
      setSession(request, admin.admin);
      return true;
    }
    const response = http.getResponse<Response>();
    response.setHeader('WWW-Authenticate', 'Bearer');
    response.setHeader('Cache-Control', 'no-store');
    throw new PlayerAuthenticationRequiredError();
  }
}

export function currentSessionFrom(request: unknown): VerifiedSession {
  const session = sessionFrom(request);
  if (!session) throw new PlayerAuthenticationRequiredError();
  return session;
}

export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): VerifiedSession =>
    currentSessionFrom(context.switchToHttp().getRequest()),
);
