import {
  Injectable,
  SetMetadata,
  UseGuards,
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { hasRecentIdentity } from '../auth/session-reauthentication.js';
import {
  AdminAuthGuard,
  AdminPermissionGuard,
  REQUIRED_PERMISSION,
  currentAdminFrom,
} from './admin-auth.guard.js';
import type { AdminPermission } from './admin-permissions.js';
import { ReauthenticationRequiredError } from './recent-identity.guard.js';

/**
 * Sensitive administrative operations: runs after the authentication and the
 * permission guards and requires a confirmation of identity of this session
 * within the last five minutes. The service checks it again with the
 * transaction instant, because the writes can wait.
 */
@Injectable()
export class AdminRecentIdentityGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const admin = currentAdminFrom(context.switchToHttp().getRequest());
    if (!hasRecentIdentity(admin.identityConfirmedAt, new Date()))
      throw new ReauthenticationRequiredError();
    return true;
  }
}

/** Authenticates an administrator, requires `permission` and a recent confirmation of identity. */
export const RequireSensitiveAdminPermission = (permission: AdminPermission) =>
  applyDecorators(
    SetMetadata(REQUIRED_PERMISSION, permission),
    UseGuards(AdminAuthGuard, AdminPermissionGuard, AdminRecentIdentityGuard),
  );
