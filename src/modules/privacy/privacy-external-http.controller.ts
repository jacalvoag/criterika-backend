import {
  Body,
  Controller,
  createParamDecorator,
  Get,
  Headers,
  Inject,
  Injectable,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Response } from 'express';
import type { JsonValue } from '../../database/persistence-values.js';
import { requestHasUndeclaredInput } from '../auth/auth-http-response.js';
import {
  parseRegistrationId,
  parseRegistrationIdempotencyKey,
} from '../auth/registration-request.js';
import {
  PlayerEconomyProblemFilter,
  problem,
  PROBLEMS,
  requestIdOf,
  sendProblem,
  type CorrelatedRequest,
  type ProblemCode,
} from '../economy/player-economy-problem.js';
import {
  PlayerEconomyRateLimitGuard,
  PlayerEconomyRateLimitedRoute,
} from '../economy/player-economy-rate-limit.guard.js';
import { readSingleFileUpload } from '../media/multipart-upload.js';
import { PlayerAuthenticationRequiredError } from '../security/player-auth.guard.js';
import {
  bearerToken,
  PlayerSessionVerifier,
} from '../security/player-session-verifier.js';
import { EmailConfirmationService } from './email-confirmation.js';
import {
  ExternalPrivacyService,
  type ChannelResult,
} from './external-privacy.js';
import {
  PrivacyAttachmentService,
  type AttachmentActor,
} from './privacy-attachments.js';
import { EVIDENCE_MAX_BYTES } from './privacy-evidence.js';
import { PrivacyIntakeService, type VerifiedIntake } from './privacy-intake.js';

const LIST_QUERY = ['cursor', 'limit'] as const;
const RETRY_SECONDS: Partial<Record<ProblemCode, number>> = {
  REQUEST_IN_PROGRESS: 1,
  SERVICE_UNAVAILABLE: 5,
};
const MISSING_FILE = {
  path: 'archivo',
  code: 'REQUIRED',
  message: 'Selecciona un documento.',
};
const ACTOR = Symbol('criterika.privacyActor');
type ActorRequest = CorrelatedRequest & { [ACTOR]?: AttachmentActor };

/**
 * Writes a service result: JSON with end() (no ETag, so no 304 on no-store
 * answers) or problem+json with the contract texts, correlation and Retry-After.
 */
function answer(
  request: CorrelatedRequest,
  response: Response,
  result: ChannelResult,
) {
  if (result.replayed !== undefined)
    response.setHeader('Idempotency-Replayed', String(result.replayed));
  if (result.status < 400) {
    response.setHeader('X-Request-Id', requestIdOf(request));
    response.setHeader('Cache-Control', 'no-store');
    if (result.status === 204) return response.status(204).end();
    return response
      .status(result.status)
      .type('application/json')
      .end(JSON.stringify(result.body));
  }
  const body = (result.body ?? {}) as {
    code?: string;
    errors?: JsonValue[];
    retryAfterSeconds?: number;
  };
  const code: ProblemCode =
    body.code && body.code in PROBLEMS
      ? (body.code as ProblemCode)
      : 'INTERNAL_ERROR';
  if (code === 'AUTHENTICATION_REQUIRED')
    response.setHeader('WWW-Authenticate', 'Bearer');
  return sendProblem(
    request,
    response,
    problem(code, body.errors),
    code === 'RATE_LIMITED' ? body.retryAfterSeconds : RETRY_SECONDS[code],
  );
}

const unauthorized = (response: Response): never => {
  response.setHeader('WWW-Authenticate', 'Bearer');
  response.setHeader('Cache-Control', 'no-store');
  throw new PlayerAuthenticationRequiredError();
};

/** PrivacyIntakeBearer only: a player access token is never accepted here. */
@Injectable()
export class PrivacyIntakeGuard implements CanActivate {
  constructor(
    @Inject(PrivacyIntakeService) private readonly intake: PrivacyIntakeService,
  ) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<ActorRequest>();
    const who = await this.intake.authenticate(request.headers.authorization);
    if (!who) unauthorized(http.getResponse<Response>());
    request[ACTOR] = { kind: 'intake', intake: who! };
    return true;
  }
}

/**
 * BearerAuth or PrivacyIntakeBearer (attachments). The intake token has its
 * own prefix, so each credential is checked only by its own verifier.
 */
@Injectable()
export class PrivacyEvidenceGuard implements CanActivate {
  constructor(
    @Inject(PrivacyIntakeService) private readonly intake: PrivacyIntakeService,
    @Inject(PlayerSessionVerifier)
    private readonly players: PlayerSessionVerifier,
  ) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<ActorRequest>();
    const header = request.headers.authorization;
    if (bearerToken(header)?.startsWith('pit1.')) {
      const who = await this.intake.authenticate(header);
      if (!who) unauthorized(http.getResponse<Response>());
      request[ACTOR] = { kind: 'intake', intake: who! };
      return true;
    }
    const result = await this.players.verify(header);
    if (!result.ok) unauthorized(http.getResponse<Response>());
    else request[ACTOR] = { kind: 'player', player: result.player };
    return true;
  }
}

const CurrentActor = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AttachmentActor => {
    const actor = context.switchToHttp().getRequest<ActorRequest>()[ACTOR];
    if (!actor) throw new PlayerAuthenticationRequiredError();
    return actor;
  },
);
const intakeOf = (actor: AttachmentActor): VerifiedIntake => {
  if (actor.kind !== 'intake') throw new PlayerAuthenticationRequiredError();
  return actor.intake;
};

/** POST /privacy/intake-challenges, .../resend and .../verify: public, limited by address. */
@Controller('api/v1/privacy/intake-challenges')
@UseGuards(PlayerEconomyRateLimitGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class PrivacyIntakeHttpController {
  constructor(
    @Inject(PrivacyIntakeService) private readonly service: PrivacyIntakeService,
  ) {}

  @Post()
  @PlayerEconomyRateLimitedRoute('privacy_intake_start')
  async start(
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    if (requestHasUndeclaredInput(request, [], true))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.start(body, key || undefined, requestIdOf(request)),
    );
  }

  @Post(':challengeId/resend')
  @PlayerEconomyRateLimitedRoute('privacy_intake_resend')
  async resend(
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('challengeId') challengeId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    if (requestHasUndeclaredInput(request, []))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.resend(
        challengeId,
        key || undefined,
        requestIdOf(request),
      ),
    );
  }

  @Post(':challengeId/verify')
  @PlayerEconomyRateLimitedRoute('privacy_intake_verify')
  async verify(
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('challengeId') challengeId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    if (requestHasUndeclaredInput(request, [], true))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.verify(
        challengeId,
        body,
        key || undefined,
        requestIdOf(request),
      ),
    );
  }
}

const invalid = (): ChannelResult => ({
  status: 400,
  body: { code: 'INVALID_REQUEST' },
});

/**
 * POST and GET /privacy/requests and GET /privacy/requests/{requestId}. The
 * address limit runs before the intake guard; the service scopes every case
 * by the verified address and re-checks the credential inside SQL.
 */
@Controller('api/v1/privacy/requests')
@UseFilters(PlayerEconomyProblemFilter)
export class ExternalPrivacyHttpController {
  constructor(
    @Inject(ExternalPrivacyService)
    private readonly service: ExternalPrivacyService,
    @Inject(PrivacyAttachmentService)
    private readonly attachments: PrivacyAttachmentService,
  ) {}

  @Post()
  @UseGuards(PlayerEconomyRateLimitGuard, PrivacyIntakeGuard)
  @PlayerEconomyRateLimitedRoute('privacy_external_request_create')
  async create(
    @CurrentActor() actor: AttachmentActor,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    if (requestHasUndeclaredInput(request, [], true))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.create(
        intakeOf(actor),
        body,
        key || undefined,
        requestIdOf(request),
      ),
    );
  }

  @Get()
  @UseGuards(PlayerEconomyRateLimitGuard, PrivacyIntakeGuard)
  @PlayerEconomyRateLimitedRoute('privacy_external_requests')
  async list(
    @CurrentActor() actor: AttachmentActor,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
  ) {
    if (requestHasUndeclaredInput(request, LIST_QUERY))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.list(intakeOf(actor), {
        cursor: request.query.cursor,
        limit: request.query.limit,
      }),
    );
  }

  @Get(':requestId')
  @UseGuards(PlayerEconomyRateLimitGuard, PrivacyIntakeGuard)
  @PlayerEconomyRateLimitedRoute('privacy_external_request_detail')
  async detail(
    @CurrentActor() actor: AttachmentActor,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('requestId') requestId: string,
  ) {
    if (requestHasUndeclaredInput(request, []))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.get(intakeOf(actor), requestId),
    );
  }

  /**
   * The multipart body is read only after the address limit and the
   * credential, bounded to 10 MiB. Anything answered before the body was
   * consumed closes the connection so the unread upload is not parsed as
   * the next request.
   */
  @Post(':requestId/attachments')
  @UseGuards(PlayerEconomyRateLimitGuard, PrivacyEvidenceGuard)
  @PlayerEconomyRateLimitedRoute('privacy_attachment_create')
  async attach(
    @CurrentActor() actor: AttachmentActor,
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Param('requestId') requestId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    const early = (result: ChannelResult) => {
      response.setHeader('Connection', 'close');
      return answer(request, response, result);
    };
    const id = parseRegistrationId(requestId);
    if (!id.ok) return early(invalid());
    const parsedKey = parseRegistrationIdempotencyKey(key || undefined);
    if (!parsedKey.ok)
      return early({ status: 400, body: { code: parsedKey.reason } });
    if (requestHasUndeclaredInput(request, [], true)) return early(invalid());
    const upload = await readSingleFileUpload(request, {
      field: 'archivo',
      maxFileBytes: EVIDENCE_MAX_BYTES,
    });
    if (!upload.ok) {
      const body: JsonValue =
        upload.code === 'VALIDATION_FAILED'
          ? { code: upload.code, errors: [MISSING_FILE] }
          : { code: upload.code };
      const result = { status: PROBLEMS[upload.code].status, body };
      return upload.code === 'PAYLOAD_TOO_LARGE' ||
        upload.code === 'INVALID_REQUEST'
        ? early(result)
        : answer(request, response, result);
    }
    return answer(
      request,
      response,
      await this.attachments.attach(actor, {
        caseId: id.value,
        upload: upload.file,
        key: parsedKey.value,
        requestId: requestIdOf(request),
      }),
    );
  }
}

/** POST /privacy/email-confirmations: public; the token is the only credential. */
@Controller('api/v1/privacy/email-confirmations')
@UseGuards(PlayerEconomyRateLimitGuard)
@UseFilters(PlayerEconomyProblemFilter)
export class EmailConfirmationHttpController {
  constructor(
    @Inject(EmailConfirmationService)
    private readonly service: EmailConfirmationService,
  ) {}

  @Post()
  @PlayerEconomyRateLimitedRoute('privacy_email_confirmation')
  async confirm(
    @Req() request: CorrelatedRequest,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    if (requestHasUndeclaredInput(request, [], true))
      return answer(request, response, invalid());
    return answer(
      request,
      response,
      await this.service.confirm(body, key || undefined, requestIdOf(request)),
    );
  }
}
