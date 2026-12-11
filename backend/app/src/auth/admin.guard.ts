import {
    Injectable,
    CanActivate,
    ExecutionContext,
    HttpStatus,
} from '@nestjs/common';

import { AppException } from '../common/app.exception.js';
import type { AuthenticatedRequest } from './types.js';

@Injectable()
export class AdminGuard implements CanActivate {

    canActivate(context: ExecutionContext): boolean {

        const request = context
            .switchToHttp()
            .getRequest<AuthenticatedRequest>();

        if (!request.user) {
            throw new AppException(
                HttpStatus.UNAUTHORIZED,
                'UNAUTHENTICATED',
                'Authentication required',
            );
        }

        if (request.user.elor !== 'N') {
            throw new AppException(
                HttpStatus.FORBIDDEN,
                'INSUFFICIENT_PERMISSIONS',
                'Admin privileges required',
            );
        }

        return true;
    }
}