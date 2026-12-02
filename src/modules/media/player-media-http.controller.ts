import {
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Param,
  Put,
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
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  CurrentSession,
  SessionAuthGuard,
} from '../security/session-auth.guard.js';
import type { VerifiedSession } from '../security/session-principal.js';
import {
  AdminProtectedMediaService,
  type AdminMediaRejection,
} from './admin-protected-media.service.js';
import { readSingleFileUpload } from './multipart-upload.js';
import {
  AVATAR_MAX_BYTES,
  PlayerMediaService,
  type FieldError,
  type MediaRejectionCode,
} from './player-media.service.js';

/** Same value as the shop: the contract asks for Retry-After without one. */
const IN_PROGRESS_RETRY_SECONDS = 1;
const SERVICE_RETRY_SECONDS = 5;
const MISSING_FILE: FieldError = {
  path: 'archivo',
  code: 'REQUIRED',
  message: 'Selecciona una imagen.',
};

function correlate(request: CorrelatedRequest, response: Response) {
  response.setHeader('X-Request-Id', requestIdOf(request));
  response.setHeader('Cache-Control', 'no-store');
}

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
  correlate(request, response);
  return response
    .status(status)
    .type('application/json')
    .end(JSON.stringify(body));
}

function reject(
  request: CorrelatedRequest,
  response: Response,
  code:
    | MediaRejectionCode
    | AdminMediaRejection
    | Extract<
        ProblemCode,
        'INVALID_REQUEST' | 'IDEMPOTENCY_KEY_REQUIRED' | 'PAYLOAD_TOO_LARGE'
      >,
  errors?: FieldError[],
) {
  // Every 401 of an authenticated resource carries the Bearer challenge.
  if (code === 'AUTHENTICATION_REQUIRED')
    response.setHeader('WWW-Authenticate', 'Bearer');
  const retry =
    code === 'REQUEST_IN_PROGRESS'
      ? IN_PROGRESS_RETRY_SECONDS
      : code === 'SERVICE_UNAVAILABLE'
        ? SERVICE_RETRY_SECONDS
        : undefined;
  return sendProblem(request, response, problem(code, errors), retry);
}

/**
 * PUT and DELETE /me/avatar. The address limit runs before the player guard;
 * the multipart body is read only after both, bounded to 5 MiB. Anything
 * answered before the body was consumed closes the connection so the unread
 * upload is not parsed as the next request.
 */
@Controller('api/v1/me/avatar')
@UseGuards(PlayerEconomyRateLimitGuard, PlayerAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PlayerAvatarHttpController {
  constructor(
    @Inject(PlayerMediaService) private readonly service: PlayerMediaService,
  ) {}

  @Put()
  @PlayerEconomyRateLimitedRoute('avatar_replace')
  async replace(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
  ) {
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok) {
      response.setHeader('Connection', 'close');
      return reject(request, response, parsedKey.reason);
    }
    if (requestHasUndeclaredInput(request, [], true)) {
      response.setHeader('Connection', 'close');
      return reject(request, response, 'INVALID_REQUEST');
    }
    const upload = await readSingleFileUpload(request, {
      field: 'archivo',
      maxFileBytes: AVATAR_MAX_BYTES,
    });
    if (!upload.ok) {
      if (
        upload.code === 'PAYLOAD_TOO_LARGE' ||
        upload.code === 'UNSUPPORTED_MEDIA_TYPE'
      )
        response.setHeader('Connection', 'close');
      return reject(
        request,
        response,
        upload.code,
        upload.code === 'VALIDATION_FAILED' ? [MISSING_FILE] : undefined,
      );
    }
    const result = await this.service.replaceAvatar(player, {
      upload: upload.file,
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return reject(request, response, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return send(request, response, 200, result.media);
  }

  @Delete()
  @PlayerEconomyRateLimitedRoute('avatar_delete')
  async remove(
    @CurrentPlayer() player: VerifiedPlayer,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
  ) {
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok) return reject(request, response, parsedKey.reason);
    if (requestHasUndeclaredInput(request, []))
      return reject(request, response, 'INVALID_REQUEST');
    const result = await this.service.removeAvatar(player, {
      key: parsedKey.value,
      requestId: requestIdOf(request),
    });
    if (result.kind === 'rejected')
      return reject(request, response, result.code);
    correlate(request, response);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    return response.status(204).end();
  }
}

function isAdmin(session: VerifiedSession): session is VerifiedAdmin {
  return session.actor.tipo === 'ADMINISTRADOR' && 'permissions' in session;
}

function isPlayer(session: VerifiedSession): session is VerifiedPlayer {
  return session.actor.tipo === 'JUGADOR';
}

/**
 * GET /media/{mediaId}: bytes only after the current right was checked in SQL.
 * A player reads their own avatar, obtained cards or stages and the evidence of
 * their own privacy requests; an administrator reads content media with
 * ADMIN_MANAGE and case evidence with ADMIN_PRIVACY. Anything else is 404, so a
 * guessed ID reveals nothing. No URL, key or token is ever exposed.
 */
@Controller('api/v1/media')
@UseGuards(PlayerEconomyRateLimitGuard, SessionAuthGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class ProtectedMediaHttpController {
  constructor(
    @Inject(PlayerMediaService) private readonly service: PlayerMediaService,
    @Inject(AdminProtectedMediaService)
    private readonly adminService: AdminProtectedMediaService,
  ) {}

  @Get(':mediaId')
  @PlayerEconomyRateLimitedRoute('media_read')
  async read(
    @CurrentSession() session: VerifiedSession,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('mediaId') mediaId: string,
  ) {
    const id = parseRegistrationId(mediaId);
    if (!id.ok || requestHasUndeclaredInput(request, []))
      return reject(request, response, 'INVALID_REQUEST');
    let result;
    if (isAdmin(session))
      result = await this.adminService.read(session, {
        mediaId: id.value,
        requestId: requestIdOf(request),
      });
    else if (isPlayer(session))
      result = await this.service.read(session, id.value);
    else return reject(request, response, 'AUTHENTICATION_REQUIRED');
    if (result.kind === 'rejected')
      return reject(request, response, result.code);
    correlate(request, response);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Disposition',
      result.contentType === 'application/pdf'
        ? `attachment; filename="${id.value}.pdf"`
        : 'inline',
    );
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; sandbox",
    );
    response.setHeader('Content-Type', result.contentType);
    response.setHeader('Content-Length', String(result.data.length));
    return response.status(200).end(result.data);
  }
}
