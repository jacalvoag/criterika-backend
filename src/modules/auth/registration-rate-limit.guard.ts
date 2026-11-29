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
  REGISTRATION_RATE_LIMITER,
  type RateLimitedOperation,
  type RegistrationRateLimiter,
} from './registration-http.controller.js';

const OPERATION_KEY = 'criterika.registrationRateLimitedOperation';

/** Names the counter a handler uses in RegistrationRateLimitGuard. */
export const RegistrationRateLimited = (operation: RateLimitedOperation) =>
  SetMetadata(OPERATION_KEY, operation);

/** Raised by the guard; AuthenticatedProblemFilter renders it as 429. */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Límite de solicitudes alcanzado.');
    this.name = 'RateLimitedError';
  }
}

/**
 * Counts every request per connection address and operation before
 * PlayerAuthGuard, so requests without a token or with an invalid one are
 * limited too and stop reaching the session lookup. The process-local limiter
 * is shared with the registration routes (one backend instance); it uses the
 * connection address (no trusted proxy) and fails closed on an invalid answer.
 */
@Injectable()
export class RegistrationRateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(REGISTRATION_RATE_LIMITER)
    private readonly limiter: RegistrationRateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const operation = this.reflector.get<RateLimitedOperation | undefined>(
      OPERATION_KEY,
      context.getHandler(),
    );
    if (!operation) throw new Error('Ruta sin límite de solicitudes.');
    const ip = context.switchToHttp().getRequest<Request>().ip;
    if (!ip || isIP(ip) === 0)
      throw new Error('Dirección de conexión no disponible.');
    const limit = await this.limiter.check(ip, operation);
    if (limit.allowed) return true;
    if (
      !Number.isInteger(limit.retryAfterSeconds) ||
      limit.retryAfterSeconds < 1 ||
      limit.retryAfterSeconds > 86400
    )
      throw new RangeError('Tiempo de espera inválido.');
    throw new RateLimitedError(limit.retryAfterSeconds);
  }
}
