import { Controller, ExecutionContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SkipThrottle, Throttle, ThrottlerException, ThrottlerModule } from '@nestjs/throttler';
import { TestAwareThrottlerGuard } from '../test-aware-throttler.guard';
import { APP_THROTTLERS } from '../throttlers';

// Stand-ins for real controllers, decorated the same way as the app's.
@Controller()
class DeskLikeController {
  today(): void {}
}

@Controller()
class WriteController {
  @Throttle({ strict: { limit: 2, ttl: 60_000 } })
  create(): void {}

  @SkipThrottle({ default: true })
  unthrottled(): void {}
}

@Throttle({ upload: { limit: 1, ttl: 3_600_000 } })
@Controller()
class UploadLikeController {
  put(): void {}
}

function contextFor(cls: object, handler: () => void, ip = '10.0.0.1'): ExecutionContext {
  const req = { ip, headers: {} };
  const res = { header: jest.fn() };
  return {
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

describe('TestAwareThrottlerGuard', () => {
  const originalEnv = process.env.NODE_ENV;
  let guard: TestAwareThrottlerGuard;

  beforeEach(async () => {
    process.env.NODE_ENV = 'development';
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(APP_THROTTLERS)],
      providers: [TestAwareThrottlerGuard],
    }).compile();
    guard = moduleRef.get(TestAwareThrottlerGuard);
    await guard.onModuleInit();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  async function hit(ctx: ExecutionContext, times: number): Promise<number> {
    let passed = 0;
    for (let i = 0; i < times; i += 1) {
      try {
        if (await guard.canActivate(ctx)) passed += 1;
      } catch (err) {
        if (err instanceof ThrottlerException) return passed;
        throw err;
      }
    }
    return passed;
  }

  it('does not apply strict (10/min) or upload (20/h) to a route that does not declare them', async () => {
    const ctx = contextFor(DeskLikeController, DeskLikeController.prototype.today);
    // Desk staff behind one hotel IP polling the board: well past 10 and 20.
    expect(await hit(ctx, 60)).toBe(60);
  });

  it('still applies the default 200/min tier to every route', async () => {
    const ctx = contextFor(DeskLikeController, DeskLikeController.prototype.today);
    expect(await hit(ctx, 205)).toBe(200);
  });

  it('applies strict only where @Throttle({ strict }) declares it', async () => {
    const ctx = contextFor(WriteController, WriteController.prototype.create);
    expect(await hit(ctx, 5)).toBe(2);
    // Another client IP has its own bucket.
    expect(await hit(contextFor(WriteController, WriteController.prototype.create, '10.0.0.2'), 1)).toBe(1);
  });

  it('applies a class-level @Throttle({ upload }) to its handlers', async () => {
    const ctx = contextFor(UploadLikeController, UploadLikeController.prototype.put);
    expect(await hit(ctx, 3)).toBe(1);
  });

  it('keeps @SkipThrottle working', async () => {
    const ctx = contextFor(WriteController, WriteController.prototype.unthrottled);
    expect(await hit(ctx, 250)).toBe(250);
  });

  it('skips all rate limiting when NODE_ENV is test', async () => {
    process.env.NODE_ENV = 'test';
    const ctx = contextFor(WriteController, WriteController.prototype.create);
    expect(await hit(ctx, 20)).toBe(20);
  });
});
