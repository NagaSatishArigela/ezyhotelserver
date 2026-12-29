/**
 * Boot-time configuration checks. Wired into ConfigModule.forRoot({ validate })
 * so the app refuses to start in production with unsafe settings (fail closed).
 * Nothing is enforced outside production, so local dev and tests keep working
 * with the .env.example placeholders. Payment settings never stop the server
 * (see paymentGatewayChoice): checkout is switched off instead.
 *
 * Pure function, no Nest imports, so it can be unit tested on its own.
 */

import { stagingConflicts } from './staging-mode';

type Env = Record<string, unknown>;

const PLACEHOLDER_PREFIX = 'change-me';
const MIN_SECRET_LENGTH = 32;

function str(env: Env, key: string): string {
  const value = env[key];
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim();
}

function checkSecret(env: Env, key: string, problems: string[]): string {
  const value = str(env, key);
  if (!value) {
    problems.push(`${key} must be set`);
  } else if (value.toLowerCase().startsWith(PLACEHOLDER_PREFIX)) {
    problems.push(`${key} still has the placeholder value from .env.example`);
  } else if (value.length < MIN_SECRET_LENGTH) {
    problems.push(`${key} must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  return value;
}

/** Every problem that would make a production boot unsafe (empty = fine). */
export function productionConfigProblems(env: Env): string[] {
  const problems: string[] = [];

  // Payment settings never stop the server: the sandbox never runs in
  // production, and a provider that can't run switches checkout off instead
  // (paymentGatewayChoice in finance/gateway/sandbox-policy).

  const jwtAccess = checkSecret(env, 'JWT_ACCESS_SECRET', problems);
  const jwtRefresh = checkSecret(env, 'JWT_REFRESH_SECRET', problems);
  if (jwtAccess && jwtAccess === jwtRefresh) {
    problems.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
  }

  const otpPepper = checkSecret(env, 'OTP_PEPPER', problems);
  const verificationPepper = checkSecret(env, 'VERIFICATION_TOKEN_PEPPER', problems);
  const lookupPepper = checkSecret(env, 'HMAC_LOOKUP_PEPPER', problems);
  const peppers = [otpPepper, verificationPepper, lookupPepper].filter(Boolean);
  if (new Set(peppers).size !== peppers.length) {
    problems.push('OTP_PEPPER, VERIFICATION_TOKEN_PEPPER and HMAC_LOOKUP_PEPPER must all be different');
  }

  const encryptionKey = str(env, 'ENCRYPTION_KEY');
  if (!/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
    problems.push('ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
  } else if (/^0+$/.test(encryptionKey)) {
    problems.push('ENCRYPTION_KEY must not be all zeros');
  }

  const origins = str(env, 'ALLOWED_ORIGINS')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0) {
    problems.push('ALLOWED_ORIGINS must list the portal and website origins');
  } else if (origins.some((origin) => origin === '*' || origin.includes('*'))) {
    problems.push('ALLOWED_ORIGINS must not contain a wildcard');
  }

  for (const key of ['DATABASE_URL', 'REDIS_URL']) {
    if (!str(env, key)) problems.push(`${key} must be set`);
  }

  return problems;
}

/** ConfigModule `validate` hook: throws in production when anything is unsafe. */
export function validateEnv(env: Env): Env {
  const conflicts = stagingConflicts(env);
  if (conflicts.length > 0) {
    throw new Error(`Refusing to start:\n - ${conflicts.join('\n - ')}`);
  }
  if (str(env, 'NODE_ENV') === 'production') {
    const problems = productionConfigProblems(env);
    if (problems.length > 0) {
      throw new Error(
        `Refusing to start in production with unsafe configuration:\n - ${problems.join('\n - ')}`,
      );
    }
  }
  return env;
}
