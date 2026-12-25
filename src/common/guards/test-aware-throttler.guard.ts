import { ExecutionContext, Injectable } from '@nestjs/common';
import {
  ThrottlerGenerateKeyFunction,
  ThrottlerGetTrackerFunction,
  ThrottlerGuard,
  ThrottlerOptions,
} from '@nestjs/throttler';

/**
 * Metadata key @Throttle() writes per named throttler in @nestjs/throttler v5
 * (`THROTTLER:LIMIT` + name, see dist/throttler.constants.js — not exported
 * from the package index). The guard unit test decorates real handlers with
 * @Throttle, so a rename in the library fails that test.
 */
const THROTTLER_LIMIT_KEY = 'THROTTLER:LIMIT';

/** The only throttler that applies to every route. */
export const ALWAYS_ON_THROTTLER = 'default';

/**
 * App-wide throttler guard.
 *
 * 1. Opt-in named tiers. @nestjs/throttler v5 runs EVERY throttler registered
 *    in ThrottlerModule.forRoot on EVERY route, using the module limit unless a
 *    route overrides it. That made `strict` (10/min) and `upload` (20/hour)
 *    apply everywhere: front-desk staff behind one hotel IP would be throttled
 *    to 10 calls a minute per route and 20 an hour on the desk board. Here only
 *    `default` (200/min) is global; `strict` and `upload` run only on routes
 *    (or controllers) that declare them with @Throttle({ strict: … }) /
 *    @Throttle({ upload: … }). @SkipThrottle still works as before.
 *
 * 2. Rate limiting is disabled under the automated test env (Jest sets
 *    NODE_ENV='test'): e2e suites fire many writes in seconds. Production/dev
 *    behaviour is unchanged — the skip is gated strictly on NODE_ENV === 'test'.
 */
@Injectable()
export class TestAwareThrottlerGuard extends ThrottlerGuard {
  protected shouldSkip(_context: ExecutionContext): Promise<boolean> {
    return Promise.resolve(process.env.NODE_ENV === 'test');
  }

  protected async handleRequest(
    context: ExecutionContext,
    limit: number,
    ttl: number,
    throttler: ThrottlerOptions,
    getTracker: ThrottlerGetTrackerFunction,
    generateKey: ThrottlerGenerateKeyFunction,
  ): Promise<boolean> {
    const name = throttler.name ?? ALWAYS_ON_THROTTLER;
    if (name !== ALWAYS_ON_THROTTLER && !this.routeDeclares(context, name)) {
      return true;
    }
    return super.handleRequest(context, limit, ttl, throttler, getTracker, generateKey);
  }

  /** Did the handler or its controller opt in to this named throttler via @Throttle? */
  private routeDeclares(context: ExecutionContext, name: string): boolean {
    const declared = this.reflector.getAllAndOverride<unknown>(THROTTLER_LIMIT_KEY + name, [
      context.getHandler(),
      context.getClass(),
    ]);
    return declared !== undefined;
  }
}
