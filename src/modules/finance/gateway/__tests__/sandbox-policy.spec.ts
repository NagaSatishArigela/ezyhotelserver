import { NotFoundException } from '@nestjs/common';
import { SandboxPaymentsGuard } from '../../../../common/guards/sandbox-payments.guard';
import { DEV_SANDBOX_SECRET, paymentGatewayChoice, sandboxPaymentsAllowed, sandboxSecret } from '../sandbox-policy';

describe('sandbox payment policy (M5)', () => {
  it('allowed in development/test, opt-in elsewhere, never in production', () => {
    expect(sandboxPaymentsAllowed({ NODE_ENV: 'development' })).toBe(true);
    expect(sandboxPaymentsAllowed({ NODE_ENV: 'test' })).toBe(true);
    expect(sandboxPaymentsAllowed({ NODE_ENV: 'staging' })).toBe(false);
    expect(sandboxPaymentsAllowed({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true' })).toBe(true);
    expect(sandboxPaymentsAllowed({ NODE_ENV: 'production', ALLOW_SANDBOX_PAYMENTS: 'true' })).toBe(false);
    expect(sandboxPaymentsAllowed({})).toBe(false);
  });

  it('dev/test may use the built-in secret; nowhere else', () => {
    expect(sandboxSecret({ NODE_ENV: 'test' })).toBe(DEV_SANDBOX_SECRET);
    expect(sandboxSecret({ NODE_ENV: 'test', SANDBOX_PAYMENT_SECRET: 'x' })).toBe('x');
    expect(() => sandboxSecret({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true' })).toThrow(/SANDBOX_PAYMENT_SECRET/);
    expect(sandboxSecret({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true', SANDBOX_PAYMENT_SECRET: 'private' })).toBe('private');
    expect(() => sandboxSecret({ NODE_ENV: 'production' })).toThrow(/only with NODE_ENV/);
  });

  it('the simulate routes are 404 unless the sandbox is allowed', () => {
    const guard = (env: Record<string, string>) => new SandboxPaymentsGuard({ get: (k: string) => env[k] } as never);
    expect(guard({ NODE_ENV: 'test' }).canActivate()).toBe(true);
    expect(() => guard({ NODE_ENV: 'staging' }).canActivate()).toThrow(NotFoundException);
    expect(guard({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true' }).canActivate()).toBe(true);
    expect(() => guard({ NODE_ENV: 'production', ALLOW_SANDBOX_PAYMENTS: 'true' }).canActivate()).toThrow(NotFoundException);
  });

  describe('paymentGatewayChoice: a payment setting never stops the server', () => {
    const disabled = (env: Record<string, string>) => paymentGatewayChoice(env).kind === 'disabled';

    it('runs the sandbox only where it is allowed', () => {
      expect(paymentGatewayChoice({ NODE_ENV: 'test' })).toEqual({ kind: 'sandbox', secret: DEV_SANDBOX_SECRET });
      expect(paymentGatewayChoice({ NODE_ENV: 'development', PAYMENT_PROVIDER: 'sandbox' }).kind).toBe('sandbox');
      expect(
        paymentGatewayChoice({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true', SANDBOX_PAYMENT_SECRET: 'private-staging' }),
      ).toEqual({ kind: 'sandbox', secret: 'private-staging' });
    });

    it('switches checkout off instead of crashing (the staging crash of Dec 29)', () => {
      expect(disabled({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'sandbox' })).toBe(true);
      expect(disabled({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'sandbox', ALLOW_SANDBOX_PAYMENTS: 'true', SANDBOX_PAYMENT_SECRET: 'x' })).toBe(true);
      expect(disabled({ NODE_ENV: 'production' })).toBe(true);
      expect(disabled({ NODE_ENV: 'staging', PAYMENT_PROVIDER: 'sandbox' })).toBe(true);
      expect(disabled({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true' })).toBe(true);
      expect(disabled({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true', SANDBOX_PAYMENT_SECRET: DEV_SANDBOX_SECRET })).toBe(true);
      expect(disabled({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'razorpay' })).toBe(true);
      expect(disabled({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'disabled' })).toBe(true);
      expect(paymentGatewayChoice({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'Sandbox' })).toEqual({
        kind: 'disabled',
        reason: 'the sandbox gateway never runs with NODE_ENV=production',
      });
    });
  });
});

