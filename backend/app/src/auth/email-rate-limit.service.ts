import { Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';

@Injectable()
export class EmailRateLimitService {
  private readonly requests = new Map<
    string,
    { count: number; expiresAt: number }
  >();

  check(
    email: string,
    action: string,
    limit: number,
    ttl: number,
  ): void {
    const now = Date.now();
    const key = `${action}:${email.trim().toLowerCase()}`;

    for (const [key, value] of this.requests) {
      if (value.expiresAt <= now) {
        this.requests.delete(key);
      }
    }

    const entry = this.requests.get(key);

    if (!entry) {
      this.requests.set(key, {
        count: 1,
        expiresAt: now + ttl,
      });

      return;
    }

    if (entry.count >= limit) {
      throw new AppException(
        429,
        'TOO_MANY_ATTEMPTS',
        'Too many requests. Please try again later.',
      );
    }

    entry.count++;
  }
}