import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Catch,
  Controller,
  Get,
  HttpException,
  Inject,
  Req,
  Res,
  UseFilters,
  UseGuards,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  PLAYER_ECONOMY_RATE_LIMITER,
  type PlayerEconomyRateLimiter,
  type PlayerEconomyRoute,
} from './player-economy-rate-limiter.js';
import { PlayerEconomyService } from './player-economy.service.js';

const REQUEST_ID = Symbol('criterika.requestId');
type CorrelatedRequest = Request & { [REQUEST_ID]?: string };

/** Problem texts from components.responses of the OpenAPI contract. */
const PROBLEMS = {
  INVALID_REQUEST: {
    status: 400,
    title: 'BadRequest',
    detail:
      'Solicitud mal formada, cursor inválido o encabezado de idempotencia ausente.',
  },
  INVALID_CURSOR: {
    status: 400,
    title: 'BadRequest',
    detail:
      'Solicitud mal formada, cursor inválido o encabezado de idempotencia ausente.',
  },
  RATE_LIMITED: {
    status: 429,
    title: 'TooManyRequests',
    detail: 'Límite de frecuencia, intentos o reenvíos alcanzado.',
  },
  VALIDATION_FAILED: {
    status: 422,
    title: 'ValidationError',
    detail:
      'Campos o relaciones de negocio inválidos; no se aplican cambios parciales.',
  },
  INTERNAL_ERROR: {
    status: 500,
    title: 'InternalError',
    detail:
      'Error interno inesperado. No expone excepciones, datos personales ni detalles de infraestructura.',
  },
} as const;
type ProblemCode = keyof typeof PROBLEMS;

function requestIdOf(request: CorrelatedRequest): string {
  request[REQUEST_ID] ??= randomUUID();
  return request[REQUEST_ID];
}

function sendProblem(
  request: CorrelatedRequest,
  response: Response,
  body: Record<string, unknown> & { status: number },
  retryAfterSeconds?: number,
) {
  const requestId = requestIdOf(request);
  response.setHeader('X-Request-Id', requestId);
  response.setHeader('Cache-Control', 'no-store');
  if (retryAfterSeconds !== undefined)
    response.setHeader('Retry-After', String(retryAfterSeconds));
  response
    .status(body.status)
    .type('application/problem+json')
    .json({ ...body, requestId });
}

function problem(code: ProblemCode, errors?: unknown[]) {
  return {
    type: 'about:blank',
    ...PROBLEMS[code],
    code,
    ...(errors && { errors }),
  };
}

/**
 * Local problem+json translation for these routes until the shared filter
 * exists: it adds X-Request-Id, requestId and Cache-Control to the 401 of the
 * player guard and hides any other failure behind 500 INTERNAL_ERROR.
 */
@Catch()
export class PlayerEconomyProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<CorrelatedRequest>();
    const response = http.getResponse<Response>();
    if (exception instanceof HttpException && exception.getStatus() === 401) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      return sendProblem(
        request,
        response,
        exception.getResponse() as { status: number },
      );
    }
    return sendProblem(request, response, problem('INTERNAL_ERROR'));
  }
}

const NO_QUERY: readonly string[] = [];
const MOVEMENT_QUERY: readonly string[] = ['cursor', 'limit'];

/** Rejects bodies (no requestBody declared) and unknown or repeated query fields. */
function invalidInput(request: Request, allowed: readonly string[]): boolean {
  const length = request.headers['content-length'];
  if (
    (length !== undefined && length !== '0') ||
    request.headers['transfer-encoding'] !== undefined
  )
    return true;
  return Object.entries(request.query).some(
    ([key, value]) => !allowed.includes(key) || typeof value !== 'string',
  );
}

@Controller('api/v1/me')
@UseGuards(PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PlayerEconomyController {
  constructor(
    @Inject(PlayerEconomyService)
    private readonly service: PlayerEconomyService,
    @Inject(PLAYER_ECONOMY_RATE_LIMITER)
    private readonly limiter: PlayerEconomyRateLimiter,
  ) {}

  @Get('economy')
  async economy(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (await this.limited(request, response, 'economy')) return;
    if (invalidInput(request, NO_QUERY))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const economy = await this.service.economyOf(player.accountId);
    return this.ok(request, response, economy);
  }

  @Get('progress')
  async progress(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (await this.limited(request, response, 'progress')) return;
    if (invalidInput(request, NO_QUERY))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const progress = await this.service.progressOf(player.accountId);
    return this.ok(request, response, progress);
  }

  @Get('gem-movements')
  async gemMovements(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (await this.limited(request, response, 'gem_movements')) return;
    if (invalidInput(request, MOVEMENT_QUERY))
      return sendProblem(request, response, problem('INVALID_REQUEST'));
    const result = await this.service.movementsOf(player.accountId, {
      cursor: request.query.cursor,
      limit: request.query.limit,
    });
    if (!result.ok)
      return sendProblem(
        request,
        response,
        result.reason === 'INVALID_CURSOR'
          ? problem('INVALID_CURSOR')
          : problem('VALIDATION_FAILED', [
              {
                path: 'limit',
                code: 'OUT_OF_RANGE',
                message: 'Debe ser un entero de 1 a 100.',
              },
            ]),
      );
    return this.ok(request, response, result.page);
  }

  /**
   * Sends 429 RATE_LIMITED and returns true when the address exceeded the
   * route limit. Like the registration routes, it uses the connection address
   * (no trusted proxy) and fails closed on an invalid limiter answer.
   */
  private async limited(
    request: CorrelatedRequest,
    response: Response,
    route: PlayerEconomyRoute,
  ): Promise<boolean> {
    const ip = request.ip;
    if (!ip || isIP(ip) === 0)
      throw new Error('Dirección de conexión no disponible.');
    const limit = await this.limiter.check(ip, route);
    if (limit.allowed) return false;
    if (
      !Number.isInteger(limit.retryAfterSeconds) ||
      limit.retryAfterSeconds < 1 ||
      limit.retryAfterSeconds > 86400
    )
      throw new RangeError('Tiempo de espera inválido.');
    sendProblem(
      request,
      response,
      problem('RATE_LIMITED'),
      limit.retryAfterSeconds,
    );
    return true;
  }

  private ok(request: CorrelatedRequest, response: Response, body: unknown) {
    // A missing player state behind an active session is an inconsistency.
    if (body === null) throw new Error('Estado de jugador ausente.');
    response.setHeader('X-Request-Id', requestIdOf(request));
    response.setHeader('Cache-Control', 'no-store');
    return response.status(200).json(body);
  }
}
