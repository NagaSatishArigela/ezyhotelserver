import { productionConfigProblems, validateEnv } from '../env.validation';

const strong = (label: string) => `${label}-0123456789abcdef0123456789abcdef`;

function goodProductionEnv(): Record<string, string> {
  return {
    NODE_ENV: 'production',
    PAYMENT_PROVIDER: 'razorpay',
    JWT_ACCESS_SECRET: strong('access'),
    JWT_REFRESH_SECRET: strong('refresh'),
    OTP_PEPPER: strong('otp'),
    VERIFICATION_TOKEN_PEPPER: strong('verify'),
    HMAC_LOOKUP_PEPPER: strong('lookup'),
    UPLOAD_SIGNING_SECRET: strong('upload'),
    ENCRYPTION_KEY: 'a1'.repeat(32),
    PUBLIC_API_URL: 'https://api.ezyhotels.example',
    ALLOWED_ORIGINS: 'https://portal.ezyhotels.example,https://ezyhotels.example',
    DATABASE_URL: 'postgresql://db/ezy',
    REDIS_URL: 'redis://cache:6379',
  };
}

describe('validateEnv', () => {
  it('accepts a complete production config', () => {
    expect(productionConfigProblems(goodProductionEnv())).toEqual([]);
    const env = goodProductionEnv();
    expect(validateEnv(env)).toBe(env);
  });

  it('enforces nothing outside production', () => {
    const env = { NODE_ENV: 'development', PAYMENT_PROVIDER: 'sandbox' };
    expect(validateEnv(env)).toBe(env);
    expect(validateEnv({ NODE_ENV: 'test' })).toEqual({ NODE_ENV: 'test' });
  });

  it('refuses sandbox or missing payment provider in production', () => {
    expect(() => validateEnv({ ...goodProductionEnv(), PAYMENT_PROVIDER: 'sandbox' })).toThrow(
      'PAYMENT_PROVIDER=sandbox is not allowed in production',
    );
    const env = goodProductionEnv();
    delete env.PAYMENT_PROVIDER;
    expect(() => validateEnv(env)).toThrow('PAYMENT_PROVIDER must be set');
  });

  it('refuses .env.example placeholders and short secrets', () => {
    const problems = productionConfigProblems({
      ...goodProductionEnv(),
      JWT_ACCESS_SECRET: 'change-me-access-secret-at-least-32-chars',
      OTP_PEPPER: 'short',
      UPLOAD_SIGNING_SECRET: '',
    });
    expect(problems).toContain('JWT_ACCESS_SECRET still has the placeholder value from .env.example');
    expect(problems).toContain('OTP_PEPPER must be at least 32 characters');
    expect(problems).toContain('UPLOAD_SIGNING_SECRET must be set');
  });

  it('requires distinct secrets', () => {
    const env = goodProductionEnv();
    const problems = productionConfigProblems({
      ...env,
      JWT_REFRESH_SECRET: env.JWT_ACCESS_SECRET,
      HMAC_LOOKUP_PEPPER: env.OTP_PEPPER,
      UPLOAD_SIGNING_SECRET: env.JWT_ACCESS_SECRET,
    });
    expect(problems).toContain('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
    expect(problems).toContain(
      'OTP_PEPPER, VERIFICATION_TOKEN_PEPPER and HMAC_LOOKUP_PEPPER must all be different',
    );
    expect(problems).toContain('UPLOAD_SIGNING_SECRET must not reuse a JWT secret');
  });

  it('requires a 64-hex ENCRYPTION_KEY', () => {
    for (const key of ['change-me-64-char-hex-aes-256-key', 'ab'.repeat(16), 'zz'.repeat(32), '0'.repeat(64)]) {
      const problems = productionConfigProblems({ ...goodProductionEnv(), ENCRYPTION_KEY: key });
      expect(problems.some((p) => p.startsWith('ENCRYPTION_KEY'))).toBe(true);
    }
  });

  it('requires an https PUBLIC_API_URL and no wildcard CORS origin', () => {
    const problems = productionConfigProblems({
      ...goodProductionEnv(),
      PUBLIC_API_URL: 'http://localhost:4000',
      ALLOWED_ORIGINS: '*',
    });
    expect(problems).toContain('PUBLIC_API_URL must be set to the https URL of this API');
    expect(problems).toContain('ALLOWED_ORIGINS must not contain a wildcard');
  });

  it('lists every problem in one error', () => {
    expect(() => validateEnv({ NODE_ENV: 'production' })).toThrow(/Refusing to start in production[\s\S]*DATABASE_URL must be set/);
  });
});

describe('validateEnv: sandbox payments outside production (M5)', () => {
  it('refuses the sandbox without NODE_ENV dev/test unless ALLOW_SANDBOX_PAYMENTS=true', () => {
    expect(() => validateEnv({})).toThrow(/sandbox payment gateway runs only/);
    expect(() => validateEnv({ NODE_ENV: 'staging', PAYMENT_PROVIDER: 'sandbox' })).toThrow(/sandbox payment gateway runs only/);
  });

  it('refuses the built-in secret outside development/test', () => {
    expect(() => validateEnv({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true' })).toThrow(/SANDBOX_PAYMENT_SECRET must be set/);
    expect(() =>
      validateEnv({ NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true', SANDBOX_PAYMENT_SECRET: 'sandbox_dev_secret' }),
    ).toThrow(/not the development default/);
    const ok = { NODE_ENV: 'staging', ALLOW_SANDBOX_PAYMENTS: 'true', SANDBOX_PAYMENT_SECRET: 'a-private-staging-secret' };
    expect(validateEnv(ok)).toBe(ok);
  });

  it('a real provider outside production needs no sandbox opt-in', () => {
    const env = { NODE_ENV: 'staging', PAYMENT_PROVIDER: 'razorpay' };
    expect(validateEnv(env)).toBe(env);
  });
});
