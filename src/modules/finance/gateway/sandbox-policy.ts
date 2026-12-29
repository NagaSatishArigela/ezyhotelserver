/**
 * When the sandbox payment gateway may be used (security review M5). The
 * sandbox confirms bookings without taking money, so it is opt-in outside
 * development/test. Pure: no Nest imports.
 *
 *  - NODE_ENV development or test: allowed.
 *  - Anything else except production (staging, preview…): only with
 *    ALLOW_SANDBOX_PAYMENTS=true.
 *  - production: never (also enforced by env.validation).
 *
 * Outside development/test the HMAC secret must be set and must not be the
 * built-in development default (anyone could sign fake payments with it).
 */

import { stagingMode, stagingSandboxSecret } from '../../../common/config/staging-mode';

export const DEV_SANDBOX_SECRET = 'sandbox_dev_secret';

type Env = Record<string, unknown>;

function s(env: Env, key: string): string {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

export function isDevOrTest(env: Env): boolean {
  const mode = s(env, 'NODE_ENV').toLowerCase();
  return mode === 'development' || mode === 'test';
}

export function sandboxPaymentsAllowed(env: Env): boolean {
  if (stagingMode(env)) return true;
  if (s(env, 'NODE_ENV').toLowerCase() === 'production') return false;
  return isDevOrTest(env) || s(env, 'ALLOW_SANDBOX_PAYMENTS').toLowerCase() === 'true';
}

/** Why the sandbox gateway can't start with this env, or null when it can. */
export function sandboxProblem(env: Env): string | null {
  if (!sandboxPaymentsAllowed(env)) {
    return 'The sandbox payment gateway runs only with NODE_ENV=development/test, or ALLOW_SANDBOX_PAYMENTS=true outside production.';
  }
  if (!isDevOrTest(env)) {
    const secret = s(env, 'SANDBOX_PAYMENT_SECRET');
    if (!secret || secret === DEV_SANDBOX_SECRET) {
      return 'SANDBOX_PAYMENT_SECRET must be set to a private value (not the development default) outside development/test.';
    }
  }
  return null;
}

/** The HMAC secret to use for the sandbox gateway (throws when not allowed). */
export function sandboxSecret(env: Env): string {
  const problem = sandboxProblem(env);
  if (problem) throw new Error(problem);
  return s(env, 'SANDBOX_PAYMENT_SECRET') || DEV_SANDBOX_SECRET;
}

/**
 * Which payment gateway to run with, decided once at boot. A setting that
 * can't run the sandbox (production, a staging box without the opt-in, a
 * missing secret) or names a provider that has no adapter yet never stops
 * the server: checkout is switched off instead, which takes no money and
 * confirms no booking, so it is always the safe fallback.
 */
export type GatewayChoice =
  | { kind: 'sandbox'; secret: string }
  | { kind: 'disabled'; reason: string };

export function paymentGatewayChoice(env: Env): GatewayChoice {
  if (stagingMode(env) && s(env, 'PAYMENT_PROVIDER').toLowerCase() !== 'disabled') {
    return { kind: 'sandbox', secret: stagingSandboxSecret(env) };
  }
  const production = s(env, 'NODE_ENV').toLowerCase() === 'production';
  const provider = s(env, 'PAYMENT_PROVIDER').toLowerCase() || (production ? 'disabled' : 'sandbox');
  if (provider === 'disabled') {
    return { kind: 'disabled', reason: 'PAYMENT_PROVIDER is not set to a real provider' };
  }
  if (provider === 'sandbox') {
    if (production) {
      return { kind: 'disabled', reason: 'the sandbox gateway never runs with NODE_ENV=production' };
    }
    const problem = sandboxProblem(env);
    if (problem) return { kind: 'disabled', reason: problem };
    return { kind: 'sandbox', secret: s(env, 'SANDBOX_PAYMENT_SECRET') || DEV_SANDBOX_SECRET };
  }
  return { kind: 'disabled', reason: `PAYMENT_PROVIDER=${provider} has no adapter yet` };
}
