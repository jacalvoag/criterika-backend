import { isIP } from 'node:net';
import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  type PlayerEconomyRateLimiter,
  type PlayerEconomyRoute,
} from './player-economy-rate-limiter.js';

const ROUTE_KEY = 'criterika.playerEconomyRoute';

/** Names the counter a handler uses in PlayerEconomyRateLimitGuard. */
export const PlayerEconomyRateLimitedRoute = (route: PlayerEconomyRoute) =>
  SetMetadata(ROUTE_KEY, route);

/** Raised by the guard; PlayerEconomyProblemFilter renders it as 429. */
export class PlayerEconomyRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Límite de solicitudes alcanzado.');
    this.name = 'PlayerEconomyRateLimitedError';
  }
}

/**
 * Counts every request per address and route before PlayerAuthGuard, so
 * requests without a token or with an invalid one are limited too and stop
 * reaching the session lookup. Like the registration routes, it uses the
 * connection address (no trusted proxy) and fails closed on an invalid
 * limiter answer.
 */
@Injectable()
export class PlayerEconomyRateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(PLAYER_ECONOMY_RATE_LIMITER)
    private readonly limiter: PlayerEconomyRateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const route = this.reflector.get<PlayerEconomyRoute | undefined>(
      ROUTE_KEY,
      context.getHandler(),
    );
    if (!route) throw new Error('Ruta sin límite de solicitudes.');
    const ip = context.switchToHttp().getRequest<Request>().ip;
    if (!ip || isIP(ip) === 0)
      throw new Error('Dirección de conexión no disponible.');
    const limit = await this.limiter.check(ip, route);
    if (limit.allowed) return true;
    if (
      !Number.isInteger(limit.retryAfterSeconds) ||
      limit.retryAfterSeconds < 1 ||
      limit.retryAfterSeconds > 86400
    )
      throw new RangeError('Tiempo de espera inválido.');
    throw new PlayerEconomyRateLimitedError(limit.retryAfterSeconds);
  }
}
