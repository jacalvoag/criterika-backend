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
  CurrentPlayer,
  PlayerAuthGuard,
} from '../security/player-auth.guard.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  EvolutionShopService,
  type EvolutionShopRejectionCode,
} from './evolution-shop.service.js';
import {
  PlayerEconomyProblemFilter,
  problem,
  requestIdOf,
  sendProblem,
  type CorrelatedRequest,
  type ProblemCode,
} from './player-economy-problem.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from './player-economy-rate-limit.guard.js';
import type { EvolutionStage } from './purchases.js';

/** Same value as the life shop (decision 2 of the PR #81 review). */
const IN_PROGRESS_RETRY_SECONDS = 1;

type ParsedBody =
  | { ok: true; stage: EvolutionStage }
  | { ok: false; code: 'INVALID_REQUEST' | 'VALIDATION_FAILED' };

/** EvolutionInput: only etapa, an integer between 1 and 3. */
function parseEvolutionBody(body: unknown): ParsedBody {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'etapa'
  )
    return { ok: false, code: 'INVALID_REQUEST' };
  const { etapa } = body as { etapa: unknown };
  if (typeof etapa !== 'number' || !Number.isInteger(etapa))
    return { ok: false, code: 'INVALID_REQUEST' };
  return etapa >= 1 && etapa <= 3
    ? { ok: true, stage: etapa as EvolutionStage }
    : { ok: false, code: 'VALIDATION_FAILED' };
}

/**
 * Evolution purchase and receipt. Same pipeline as LifeShopController: the
 * address limit runs before authentication and every answer carries
 * X-Request-Id and no-store.
 */
@Controller('api/v1')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class EvolutionShopController {
  constructor(
    @Inject(EvolutionShopService)
    private readonly service: EvolutionShopService,
  ) {}

  @Post('collection/cards/:cardId/evolutions')
  @PlayerEconomyRateLimitedRoute('evolution_purchases')
  async purchase(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('cardId') cardId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const card = parseRegistrationId(cardId);
    if (!card.ok) return this.reject(request, response, 'INVALID_REQUEST');
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok) return this.reject(request, response, parsedKey.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return this.reject(request, response, 'INVALID_REQUEST');
    const parsed = parseEvolutionBody(body);
    if (!parsed.ok) return this.reject(request, response, parsed.code);
    const result = await this.service.purchase(player, {
      cardId: card.value,
      stage: parsed.stage,
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return this.reject(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return this.send(request, response, 201, result.receipt);
  }

  @Get('me/evolution-purchases/:purchaseId')
  @PlayerEconomyRateLimitedRoute('evolution_purchase_receipt')
  async receipt(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('purchaseId') purchaseId: string,
  ) {
    const id = parseRegistrationId(purchaseId);
    if (!id.ok || requestHasUndeclaredInput(request, []))
      return this.reject(request, response, 'INVALID_REQUEST');
    const result = await this.service.receipt(player, id.value);
    if (result.kind === 'rejected')
      return this.reject(request, response, result.code);
    return this.send(request, response, 200, result.receipt);
  }

  /** end(), not json(): no ETag nor 304 on a no-store receipt. */
  private send(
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

  private reject(
    request: CorrelatedRequest,
    response: Response,
    code:
      | EvolutionShopRejectionCode
      | Extract<
          ProblemCode,
          'INVALID_REQUEST' | 'IDEMPOTENCY_KEY_REQUIRED' | 'VALIDATION_FAILED'
        >,
  ) {
    if (code === 'AUTHENTICATION_REQUIRED')
      response.setHeader('WWW-Authenticate', 'Bearer');
    return sendProblem(
      request,
      response,
      problem(code),
      code === 'REQUEST_IN_PROGRESS' ? IN_PROGRESS_RETRY_SECONDS : undefined,
    );
  }
}
