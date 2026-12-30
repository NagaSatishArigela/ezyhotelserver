import { corsOrigins, stagingConflicts, stagingMode, stagingSandboxSecret } from '../staging-mode';
import { validateEnv } from '../env.validation';
import { paymentGatewayChoice, sandboxPaymentsAllowed } from '../../../modules/finance/gateway/sandbox-policy';

const jwt = 'access-0123456789abcdef0123456789abcdef';

describe('staging mode (STAGING_MODE=true)', () => {
  it('is on only with STAGING_MODE=true', () => {
    expect(stagingMode({})).toBe(false);
    expect(stagingMode({ STAGING_MODE: 'false' })).toBe(false);
    expect(stagingMode({ STAGING_MODE: 'yes' })).toBe(false);
    expect(stagingMode({ STAGING_MODE: ' TRUE ' })).toBe(true);
  });

  it('runs the sandbox even with NODE_ENV=production, with a secret derived from the JWT secret', () => {
    const env = { NODE_ENV: 'production', STAGING_MODE: 'true', JWT_ACCESS_SECRET: jwt };
    const choice = paymentGatewayChoice(env);
    expect(choice.kind).toBe('sandbox');
    expect(choice.kind === 'sandbox' && choice.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(choice.kind === 'sandbox' && choice.secret).not.toBe(jwt);
    expect(sandboxPaymentsAllowed(env)).toBe(true);
    // The same secret each start, so a checkout started before a restart still verifies.
    expect(stagingSandboxSecret(env)).toBe(stagingSandboxSecret({ ...env }));
    expect(stagingSandboxSecret({ ...env, SANDBOX_PAYMENT_SECRET: 'set-by-hand' })).toBe('set-by-hand');
    expect(stagingSandboxSecret({ ...env, SANDBOX_PAYMENT_SECRET: 'sandbox_dev_secret' })).not.toBe('sandbox_dev_secret');
    expect(paymentGatewayChoice({ ...env, PAYMENT_PROVIDER: 'disabled' }).kind).toBe('disabled');
  });

  it('changes nothing without the switch: production never runs the sandbox', () => {
    expect(paymentGatewayChoice({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'sandbox', JWT_ACCESS_SECRET: jwt }).kind).toBe('disabled');
    expect(sandboxPaymentsAllowed({ NODE_ENV: 'production', ALLOW_SANDBOX_PAYMENTS: 'true' })).toBe(false);
  });

  it('refuses to start next to a real payment provider or real gateway keys', () => {
    expect(stagingConflicts({ STAGING_MODE: 'true' })).toEqual([]);
    expect(stagingConflicts({ STAGING_MODE: 'true', PAYMENT_PROVIDER: 'sandbox' })).toEqual([]);
    expect(stagingConflicts({ STAGING_MODE: 'true', PAYMENT_PROVIDER: 'razorpay' })).toHaveLength(1);
    expect(stagingConflicts({ STAGING_MODE: 'true', RAZORPAY_KEY_ID: 'rzp_live_x' })).toHaveLength(1);
    expect(stagingConflicts({ PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_x' })).toEqual([]);
    expect(() => validateEnv({ STAGING_MODE: 'true', PAYMENT_PROVIDER: 'razorpay' })).toThrow(/cannot run with PAYMENT_PROVIDER=razorpay/);
    const ok = { STAGING_MODE: 'true', JWT_ACCESS_SECRET: jwt };
    expect(validateEnv(ok)).toBe(ok);
  });

  it('needs the JWT secret to derive the sandbox secret', () => {
    expect(() => stagingSandboxSecret({ STAGING_MODE: 'true' })).toThrow(/JWT_ACCESS_SECRET/);
  });
});

describe('corsOrigins', () => {
  it('is just ALLOWED_ORIGINS outside staging', () => {
    expect(corsOrigins({ ALLOWED_ORIGINS: 'https://a.example, https://b.example/' })).toEqual(['https://a.example', 'https://b.example']);
    expect(corsOrigins({})).toEqual([]);
  });

  it('adds the staging portal and website in staging mode, once each', () => {
    expect(corsOrigins({ STAGING_MODE: 'true', ALLOWED_ORIGINS: 'https://ezyhotels-portal.netlify.app' })).toEqual([
      'https://ezyhotels-portal.netlify.app',
      'https://ezyhotelweb.vercel.app',
    ]);
  });
});
