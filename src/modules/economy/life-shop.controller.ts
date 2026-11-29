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
  LifeShopService,
  type LifeShopRejectionCode,
} from './life-shop.service.js';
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
import { LIFE_PACKAGES, type LifePackageId } from './purchases.js';

/**
 * The contract asks for Retry-After on REQUEST_IN_PROGRESS without a value;
 * decision 2 of the PR #81 review fixes it at one second. The 429 keeps the
 * limiter's own value.
 */
const IN_PROGRESS_RETRY_SECONDS = 1;

type ParsedBody =
  | { ok: true; packageId: LifePackageId }
  | { ok: false; code: 'INVALID_REQUEST' | 'VALIDATION_FAILED' };

/** LifePurchaseInput: only paqueteId, a string from the package enum. */
function parsePurchaseBody(body: unknown): ParsedBody {
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join() !== 'paqueteId'
  )
    return { ok: false, code: 'INVALID_REQUEST' };
  const { paqueteId } = body as { paqueteId: unknown };
  if (typeof paqueteId !== 'string')
    return { ok: false, code: 'INVALID_REQUEST' };
  return Object.hasOwn(LIFE_PACKAGES, paqueteId)
    ? { ok: true, packageId: paqueteId as LifePackageId }
    : { ok: false, code: 'VALIDATION_FAILED' };
}

/**
 * Life shop (BE-R05). The address limit runs before authentication, like the
 * other economy routes, and every answer carries X-Request-Id and no-store.
 */
@Controller('api/v1')
// Guards run in order: the address limit is evaluated before authentication.
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class LifeShopController {
  constructor(
    @Inject(LifeShopService) private readonly service: LifeShopService,
  ) {}

  @Get('shop/life-packages')
  @PlayerEconomyRateLimitedRoute('life_packages')
  async packages(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (requestHasUndeclaredInput(request, []))
      return this.reject(request, response, 'INVALID_REQUEST');
    const result = await this.service.packages(player);
    if (result.kind === 'rejected')
      return this.reject(request, response, result.code);
    return this.send(request, response, 200, result.view);
  }

  @Post('me/life-purchases')
  @PlayerEconomyRateLimitedRoute('life_purchases')
  async purchase(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok) return this.reject(request, response, parsedKey.reason);
    if (requestHasUndeclaredInput(request, [], true))
      return this.reject(request, response, 'INVALID_REQUEST');
    const parsed = parsePurchaseBody(body);
    if (!parsed.ok) return this.reject(request, response, parsed.code);
    const result = await this.service.purchase(player, {
      packageId: parsed.packageId,
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return this.reject(request, response, result.code);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return this.send(request, response, 201, result.receipt);
  }

  @Get('me/life-purchases/:purchaseId')
  @PlayerEconomyRateLimitedRoute('life_purchase_receipt')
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

  /**
   * end(), not json(): Express would add an ETag and turn a GET with a
   * matching If-None-Match into a 304 without body. The shop views and
   * receipts are no-store and the contract defines no conditional caching.
   */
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
      | LifeShopRejectionCode
      | Extract<
          ProblemCode,
          'INVALID_REQUEST' | 'IDEMPOTENCY_KEY_REQUIRED' | 'VALIDATION_FAILED'
        >,
  ) {
    // Every 401 of an authenticated resource carries the Bearer challenge.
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
