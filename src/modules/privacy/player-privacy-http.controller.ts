import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import {
  parseRegistrationId,
  parseRegistrationIdempotencyKey,
} from '../auth/registration-request.js';
import {
  PlayerEconomyProblemFilter,
  problem,
  requestIdOf,
  sendProblem,
  type CorrelatedRequest,
  type ProblemCode,
} from '../economy/player-economy-problem.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from '../economy/player-economy-rate-limit.guard.js';
import {
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  parsePrivacyMessageInput,
  parsePrivacyRequestInput,
  type FieldError,
} from './player-privacy-input.js';
import {
  PlayerPrivacyService,
  type PrivacyRejectionCode,
} from './player-privacy.service.js';
import { PrivacyHelpService } from './privacy-help.js';

/** Same value as the shop: the contract asks for Retry-After without one. */
const IN_PROGRESS_RETRY_SECONDS = 1;
const LIST_QUERY = ['cursor', 'limit'] as const;

/**
 * end(), not json(): Express would add an ETag and turn a GET with a matching
 * If-None-Match into a 304 without body; these answers are no-store.
 */
function send(
  request: CorrelatedRequest,
  response: Response,
  status: number,
  body: unknown,
) {
  response.setHeader('X-Request-Id', requestIdOf(request));
  response.setHeader('Cache-Control', 'no-store');
  return response
    .status(status)
    .type('application/json')
    .end(JSON.stringify(body));
}

function reject(
  request: CorrelatedRequest,
  response: Response,
  code:
    | PrivacyRejectionCode
    | Extract<
        ProblemCode,
        | 'INVALID_REQUEST'
        | 'IDEMPOTENCY_KEY_REQUIRED'
        | 'LEGAL_CONFIGURATION_MISSING'
      >,
  errors?: FieldError[],
) {
  // Every 401 of an authenticated resource carries the Bearer challenge.
  if (code === 'AUTHENTICATION_REQUIRED')
    response.setHeader('WWW-Authenticate', 'Bearer');
  return sendProblem(
    request,
    response,
    problem(code, errors),
    code === 'REQUEST_IN_PROGRESS' ? IN_PROGRESS_RETRY_SECONDS : undefined,
  );
}

/** GET /privacy/help: public (security: []), limited by address only. */
@Controller('api/v1/privacy')
@UseGuards(PlayerEconomyRateLimitGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PrivacyHelpHttpController {
  constructor(
    @Inject(PrivacyHelpService) private readonly service: PrivacyHelpService,
  ) {}

  @Get('help')
  @PlayerEconomyRateLimitedRoute('privacy_help')
  async help(@Req() request: CorrelatedRequest, @Res() response: Response) {
    if (requestHasUndeclaredInput(request, []))
      return reject(request, response, 'INVALID_REQUEST');
    const help = await this.service.help();
    if (!help) return reject(request, response, 'LEGAL_CONFIGURATION_MISSING');
    return send(request, response, 200, help);
  }
}

/**
 * Own privacy requests. The address limit runs before the player guard. No
 * game permission, sanction or pending acceptance is asked
 * (PRIVACY_SELF_OR_VERIFIED_INTAKE); ownership is decided by the service.
 */
@Controller('api/v1/me/privacy/requests')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PlayerPrivacyHttpController {
  constructor(
    @Inject(PlayerPrivacyService)
    private readonly service: PlayerPrivacyService,
  ) {}

  @Get()
  @PlayerEconomyRateLimitedRoute('privacy_requests')
  async list(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (requestHasUndeclaredInput(request, LIST_QUERY))
      return reject(request, response, 'INVALID_REQUEST');
    const result = await this.service.list(player, {
      cursor: request.query.cursor,
      limit: request.query.limit,
    });
    if (result.kind === 'rejected')
      return reject(request, response, result.code);
    return send(request, response, 200, result.page);
  }

  @Post()
  @PlayerEconomyRateLimitedRoute('privacy_request_create')
  async create(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok) return reject(request, response, parsedKey.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return reject(request, response, 'INVALID_REQUEST');
    const parsed = parsePrivacyRequestInput(body);
    if (!parsed.ok)
      return reject(
        request,
        response,
        parsed.code,
        parsed.code === 'VALIDATION_FAILED' ? parsed.errors : undefined,
      );
    const result = await this.service.create(player, {
      input: parsed.value,
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return reject(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return send(request, response, 202, result.receipt);
  }

  @Get(':requestId')
  @PlayerEconomyRateLimitedRoute('privacy_request_detail')
  async detail(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('requestId') requestId: string,
  ) {
    const id = parseRegistrationId(requestId);
    if (!id.ok || requestHasUndeclaredInput(request, []))
      return reject(request, response, 'INVALID_REQUEST');
    const result = await this.service.get(player, id.value);
    if (result.kind === 'rejected')
      return reject(request, response, result.code);
    return send(request, response, 200, result.request);
  }

  @Post(':requestId/messages')
  @PlayerEconomyRateLimitedRoute('privacy_message_create')
  async message(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('requestId') requestId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const id = parseRegistrationId(requestId);
    if (!id.ok) return reject(request, response, 'INVALID_REQUEST');
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok) return reject(request, response, parsedKey.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return reject(request, response, 'INVALID_REQUEST');
    const parsed = parsePrivacyMessageInput(body);
    if (!parsed.ok)
      return reject(
        request,
        response,
        parsed.code,
        parsed.code === 'VALIDATION_FAILED' ? parsed.errors : undefined,
      );
    const result = await this.service.addMessage(player, {
      caseId: id.value,
      message: parsed.value,
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return reject(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return send(request, response, 201, result.message);
  }
}
