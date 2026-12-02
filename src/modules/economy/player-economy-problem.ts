import { randomUUID } from 'node:crypto';
import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { PlayerEconomyRateLimitedError } from './player-economy-rate-limit.guard.js';

export const REQUEST_ID = Symbol('criterika.requestId');
export type CorrelatedRequest = Request & { [REQUEST_ID]?: string };

/** Problem texts from components.responses of the OpenAPI contract. */
const CONFLICT = {
  status: 409,
  title: 'Conflict',
  detail:
    'Conflicto de estado: saldo, vidas, ejecución, publicación, idempotencia o estructura fijada.',
} as const;

export const PROBLEMS = {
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
  IDEMPOTENCY_KEY_REQUIRED: {
    status: 400,
    title: 'BadRequest',
    detail:
      'Solicitud mal formada, cursor inválido o encabezado de idempotencia ausente.',
  },
  AUTHENTICATION_REQUIRED: {
    status: 401,
    title: 'Unauthorized',
    detail:
      'Credenciales, código, token o sesión no válidos. No revela si existe una cuenta.',
  },
  /** Privacy intake codes and rectified email tokens: unknown, wrong, used or exhausted. */
  CODE_INVALID: {
    status: 401,
    title: 'Unauthorized',
    detail:
      'Credenciales, código, token o sesión no válidos. No revela si existe una cuenta.',
  },
  /** Only for a credential that would otherwise be accepted. */
  CODE_EXPIRED: {
    status: 401,
    title: 'Unauthorized',
    detail:
      'Credenciales, código, token o sesión no válidos. No revela si existe una cuenta.',
  },
  ACCOUNT_RESTRICTED: {
    status: 403,
    title: 'Forbidden',
    detail:
      'Rol, sanción, confirmación reciente o aceptación vigente impide esta operación.',
  },
  REAUTHENTICATION_REQUIRED: {
    status: 403,
    title: 'Forbidden',
    detail:
      'Rol, sanción, confirmación reciente o aceptación vigente impide esta operación.',
  },
  ACCEPTANCE_REQUIRED: {
    status: 403,
    title: 'Forbidden',
    detail:
      'Rol, sanción, confirmación reciente o aceptación vigente impide esta operación.',
  },
  RESOURCE_NOT_FOUND: {
    status: 404,
    title: 'NotFound',
    detail: 'Recurso inexistente o no accesible para este actor.',
  },
  INSUFFICIENT_GEMS: CONFLICT,
  LIFE_CAP_EXCEEDED: CONFLICT,
  EVOLUTION_ORDER_REQUIRED: CONFLICT,
  EVOLUTION_ALREADY_OWNED: CONFLICT,
  IDEMPOTENCY_KEY_REUSED: CONFLICT,
  REQUEST_IN_PROGRESS: CONFLICT,
  STATE_CONFLICT: CONFLICT,
  ACTIVE_ATTEMPT_EXISTS: CONFLICT,
  NO_LIVES: CONFLICT,
  LEVEL_UNAVAILABLE: CONFLICT,
  ATTEMPT_FINISHED: CONFLICT,
  EXECUTION_NOT_CURRENT: CONFLICT,
  ANSWER_ALREADY_CONFIRMED: CONFLICT,
  PRIVACY_REQUEST_PENDING: CONFLICT,
  LEGAL_CONFIGURATION_MISSING: {
    status: 503,
    title: 'Unavailable',
    detail:
      'Servicio no disponible; no asumir éxito o fallo de una operación sin consultar resultado.',
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    title: 'Unavailable',
    detail:
      'Servicio no disponible; no asumir éxito o fallo de una operación sin consultar resultado.',
  },
  PAYLOAD_TOO_LARGE: {
    status: 413,
    title: 'PayloadTooLarge',
    detail: 'Archivo o petición supera el límite anunciado.',
  },
  UNSUPPORTED_MEDIA_TYPE: {
    status: 415,
    title: 'UnsupportedMediaType',
    detail: 'Tipo de contenido no permitido.',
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
export type ProblemCode = keyof typeof PROBLEMS;

export function requestIdOf(request: CorrelatedRequest): string {
  request[REQUEST_ID] ??= randomUUID();
  return request[REQUEST_ID];
}

export function sendProblem(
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

export function problem(code: ProblemCode, errors?: unknown[]) {
  return {
    type: 'about:blank',
    ...PROBLEMS[code],
    code,
    ...(errors && { errors }),
  };
}

/**
 * Local problem+json translation for these routes until the shared filter
 * exists: it renders the 429 of the rate limit guard, adds X-Request-Id,
 * requestId and Cache-Control to the 401 of the player guard and hides any
 * other failure behind 500 INTERNAL_ERROR.
 */
@Catch()
export class PlayerEconomyProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<CorrelatedRequest>();
    const response = http.getResponse<Response>();
    if (exception instanceof PlayerEconomyRateLimitedError)
      return sendProblem(
        request,
        response,
        problem('RATE_LIMITED'),
        exception.retryAfterSeconds,
      );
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
