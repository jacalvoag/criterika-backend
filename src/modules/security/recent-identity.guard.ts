import {
  HttpException,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { hasRecentIdentity } from '../auth/session-reauthentication.js';
import { currentSessionFrom } from './session-auth.guard.js';

export const REAUTHENTICATION_REQUIRED_CODE = 'REAUTHENTICATION_REQUIRED';

/** 403 without detail: the client must call POST /auth/reauthentications. */
export class ReauthenticationRequiredError extends HttpException {
  constructor() {
    super(
      {
        type: 'about:blank',
        title: 'Forbidden',
        status: 403,
        detail: 'Se requiere confirmar la identidad en esta sesión.',
        code: REAUTHENTICATION_REQUIRED_CODE,
      },
      403,
    );
    this.name = 'ReauthenticationRequiredError';
  }
}

/**
 * Sensitive operations: runs after an authentication guard and requires a confirmation
 * of identity of this session within the last five minutes. It does not
 * replace the permission check of the operation.
 */
@Injectable()
export class RecentIdentityGuard implements CanActivate {
  constructor(private readonly clock: () => Date = () => new Date()) {}

  canActivate(context: ExecutionContext): boolean {
    const player = currentSessionFrom(context.switchToHttp().getRequest());
    if (!hasRecentIdentity(player.identityConfirmedAt, this.clock()))
      throw new ReauthenticationRequiredError();
    return true;
  }
}
