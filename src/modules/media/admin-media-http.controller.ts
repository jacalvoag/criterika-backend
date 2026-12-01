import {
  Controller,
  Delete,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import multer from 'multer';
import { AuthenticatedProblemFilter } from '../auth/authenticated-problem.filter.js';
import {
  RegistrationRateLimitGuard,
  RegistrationRateLimited,
} from '../auth/registration-rate-limit.guard.js';
import {
  CurrentAdmin,
  RequireAdminPermission,
} from '../security/admin-auth.guard.js';
import {
  adminWritePreconditions,
  beginAdminResponse,
  sendAdminJson,
  sendAdminProblem,
  type AdminProblemCode,
} from '../security/admin-http.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import {
  AdminMediaService,
  type MediaWriteResult,
} from './admin-media.service.js';
import { MAX_MEDIA_BYTES } from './media-image-processor.js';
import {
  MEDIA_USES,
  type MediaUse,
} from './repositories/admin-media.repository.js';

/** Room for the multipart envelope around a file of at most 5 MiB. */
const MAX_REQUEST_BYTES = MAX_MEDIA_BYTES + 64 * 1024;

const parser = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_MEDIA_BYTES,
    files: 1,
    fields: 1,
    parts: 2,
    fieldNameSize: 32,
    fieldSize: 64,
    headerPairs: 16,
  },
}).single('archivo');

type Parsed =
  | { ok: true; file: Buffer; uso: MediaUse }
  | { ok: false; code: AdminProblemCode };

function parseMultipart(request: Request, response: Response): Promise<Parsed> {
  return new Promise((resolve) => {
    parser(request, response, (error: unknown) => {
      if (error) {
        const code = (error as { code?: unknown }).code;
        return resolve({
          ok: false,
          code:
            code === 'LIMIT_FILE_SIZE'
              ? 'PAYLOAD_TOO_LARGE'
              : 'INVALID_REQUEST',
        });
      }
      const file = request.file?.buffer;
      const uso = (request.body as Record<string, unknown> | undefined)?.uso;
      if (!file || typeof uso !== 'string')
        return resolve({ ok: false, code: 'INVALID_REQUEST' });
      if (!(MEDIA_USES as readonly string[]).includes(uso))
        return resolve({ ok: false, code: 'VALIDATION_FAILED' });
      resolve({ ok: true, file, uso: uso as MediaUse });
    });
  });
}

/**
 * The two administrative media operations (ADMIN_MANAGE). Uploads are
 * private: nothing here returns a URL or serves the binary.
 */
@Controller('api/v1/admin/media')
@UseGuards(RegistrationRateLimitGuard)
@UseFilters(AuthenticatedProblemFilter)
export class AdminMediaHttpController {
  constructor(
    @Inject(AdminMediaService) private readonly service: AdminMediaService,
  ) {}

  @Post()
  @RegistrationRateLimited('admin_media_upload')
  @RequireAdminPermission('ADMIN_MANAGE')
  async upload(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Headers('idempotency-key') key: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      requireIfMatch: false,
      hasId: false,
      hasBody: true,
    });
    if (!pre) return;
    if (!/^multipart\/form-data;/i.test(request.headers['content-type'] ?? ''))
      return sendAdminProblem(response, requestId, 'UNSUPPORTED_MEDIA_TYPE');
    const length = Number(request.headers['content-length']);
    if (Number.isFinite(length) && length > MAX_REQUEST_BYTES)
      return sendAdminProblem(response, requestId, 'PAYLOAD_TOO_LARGE');
    const parsed = await parseMultipart(request, response);
    if (!parsed.ok) return sendAdminProblem(response, requestId, parsed.code);
    return this.answer(
      response,
      requestId,
      await this.service.upload(admin, {
        uso: parsed.uso,
        file: parsed.file,
        key: pre.key,
        requestId,
      }),
    );
  }

  @Delete(':mediaId')
  @RegistrationRateLimited('admin_media_delete')
  @RequireAdminPermission('ADMIN_MANAGE')
  async remove(
    @CurrentAdmin() admin: VerifiedAdmin,
    @Req() request: Request,
    @Res() response: Response,
    @Param('mediaId') mediaId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    const requestId = beginAdminResponse(response);
    const pre = adminWritePreconditions(request, response, requestId, {
      key,
      id: mediaId,
      requireIfMatch: false,
      hasId: true,
      hasBody: false,
    });
    if (!pre) return;
    return this.answer(
      response,
      requestId,
      await this.service.remove(admin, {
        id: pre.id!,
        key: pre.key,
        requestId,
      }),
    );
  }

  private answer(
    response: Response,
    requestId: string,
    result: MediaWriteResult,
  ) {
    if (result.kind === 'unavailable')
      return sendAdminProblem(response, requestId, 'SERVICE_UNAVAILABLE');
    if (result.kind === 'rejected')
      return sendAdminProblem(response, requestId, result.code, result.errors);
    response.setHeader('Idempotency-Replayed', String(result.replayed));
    if (result.body === null) return response.status(result.status).end();
    return sendAdminJson(response, result.status, result.body);
  }
}
