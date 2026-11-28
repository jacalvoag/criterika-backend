import {
  createParamDecorator,
  HttpException,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  PLAYER_AUTHENTICATION_ERROR_CODE,
  PlayerSessionVerifier,
  type VerifiedPlayer,
} from './player-session-verifier.js';
import { setSession } from './session-principal.js';

const PLAYER = Symbol('criterika.verifiedPlayer');
type PlayerRequest = Request & { [PLAYER]?: VerifiedPlayer };

/** 401 without internal detail; the shared problem filter adds correlation. */
export class PlayerAuthenticationRequiredError extends HttpException {
  constructor() {
    super(
      {
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail:
          'Credenciales, código, token o sesión no válidos. No revela si existe una cuenta.',
        code: PLAYER_AUTHENTICATION_ERROR_CODE,
      },
      401,
    );
    this.name = 'PlayerAuthenticationRequiredError';
  }
}

/** Verifies identity and player role only; each service decides the operation permission. */
@Injectable()
export class PlayerAuthGuard implements CanActivate {
  constructor(private readonly verifier: PlayerSessionVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<PlayerRequest>();
    const result = await this.verifier.verify(request.headers.authorization);
    if (!result.ok) {
      const response = http.getResponse<Response>();
      response.setHeader('WWW-Authenticate', 'Bearer');
      response.setHeader('Cache-Control', 'no-store');
      throw new PlayerAuthenticationRequiredError();
    }
    request[PLAYER] = result.player;
    setSession(request, result.player);
    return true;
  }
}

/** Reads the identity set by PlayerAuthGuard; fails closed if the guard did not run. */
export function currentPlayerFrom(request: unknown): VerifiedPlayer {
  const player = (request as PlayerRequest | null)?.[PLAYER];
  if (!player) throw new PlayerAuthenticationRequiredError();
  return player;
}

export const CurrentPlayer = createParamDecorator(
  (_data: unknown, context: ExecutionContext): VerifiedPlayer =>
    currentPlayerFrom(context.switchToHttp().getRequest()),
);
