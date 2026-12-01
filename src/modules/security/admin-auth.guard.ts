import {
  applyDecorators,
  createParamDecorator,
  HttpException,
  Injectable,
  SetMetadata,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import {
  hasAdminPermission,
  type AdminPermission,
} from './admin-permissions.js';
import {
  AdminSessionVerifier,
  type VerifiedAdmin,
} from './admin-session-verifier.js';
import { PlayerAuthenticationRequiredError } from './player-auth.guard.js';
import { setSession } from './session-principal.js';

const ADMIN = Symbol('criterika.verifiedAdmin');
type AdminRequest = Request & { [ADMIN]?: VerifiedAdmin };
export const REQUIRED_PERMISSION = 'criterika.requiredAdminPermission';

/** Verifies identity and administrator role only; AdminPermissionGuard checks the permission. */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(private readonly verifier: AdminSessionVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<AdminRequest>();
    const result = await this.verifier.verify(request.headers.authorization);
    if (!result.ok) {
      const response = http.getResponse<Response>();
      response.setHeader('WWW-Authenticate', 'Bearer');
      response.setHeader('Cache-Control', 'no-store');
      throw new PlayerAuthenticationRequiredError();
    }
    request[ADMIN] = result.admin;
    setSession(request, result.admin);
    return true;
  }
}

/** 403 without detail: authenticated, but the permission is missing. */
export class AdminOperationForbiddenError extends HttpException {
  constructor() {
    super(
      {
        type: 'about:blank',
        title: 'Forbidden',
        status: 403,
        detail: 'La operación no está permitida para esta cuenta.',
        code: 'OPERATION_FORBIDDEN',
      },
      403,
    );
    this.name = 'AdminOperationForbiddenError';
  }
}

@Injectable()
export class AdminPermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const admin = currentAdminFrom(context.switchToHttp().getRequest());
    const required = this.reflector.getAllAndOverride<AdminPermission>(
      REQUIRED_PERMISSION,
      [context.getHandler(), context.getClass()],
    );
    // A route that forgot to declare its permission is closed, not open.
    if (!required || !hasAdminPermission(admin.permissions, required))
      throw new AdminOperationForbiddenError();
    return true;
  }
}

/** Authenticates an administrator and requires `permission` on the route. */
export const RequireAdminPermission = (permission: AdminPermission) =>
  applyDecorators(
    SetMetadata(REQUIRED_PERMISSION, permission),
    UseGuards(AdminAuthGuard, AdminPermissionGuard),
  );

/** Reads the identity set by AdminAuthGuard; fails closed if the guard did not run. */
export function currentAdminFrom(request: unknown): VerifiedAdmin {
  const admin = (request as AdminRequest | null)?.[ADMIN];
  if (!admin) throw new PlayerAuthenticationRequiredError();
  return admin;
}

export const CurrentAdmin = createParamDecorator(
  (_data: unknown, context: ExecutionContext): VerifiedAdmin =>
    currentAdminFrom(context.switchToHttp().getRequest()),
);
