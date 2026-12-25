import { ThrottlerOptions } from '@nestjs/throttler';

/**
 * Tiered rate limits (E17). Naming convention:
 *  default — every route (search, list, desk reads): 200/min per IP per route
 *  strict  — ONLY routes that declare @Throttle({ strict: … }) (auth, writes)
 *  upload  — ONLY routes that declare @Throttle({ upload: … }) (file I/O)
 * TestAwareThrottlerGuard makes `strict` and `upload` opt-in: without it,
 * @nestjs/throttler v5 would apply all three to every route.
 */
export const APP_THROTTLERS: ThrottlerOptions[] = [
  { name: 'default', ttl: 60_000, limit: 200 },
  { name: 'strict', ttl: 60_000, limit: 10 },
  { name: 'upload', ttl: 3_600_000, limit: 20 },
];
