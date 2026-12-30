/**
 * Staging mode: one switch, STAGING_MODE=true, for a staging or demo server.
 * It turns on what testers need there, and nothing else reads it:
 *
 *  - sandbox payments (fake money), with a sandbox secret derived from the
 *    server's own JWT secret when SANDBOX_PAYMENT_SECRET is not set;
 *  - the sign-up code in the OTP response, so no SMS gateway is needed;
 *  - demo accounts and hotels, built at start-up, and one-tap demo sign-ins;
 *  - CORS for the staging portal and website, on top of ALLOWED_ORIGINS.
 *
 * It works whatever NODE_ENV says (the image always sets production), so it
 * must never be set on the real production server. To make a mistake loud,
 * the server refuses to start with STAGING_MODE=true next to a real payment
 * provider or real gateway keys. Pure: no Nest imports.
 */
import { createHmac } from 'crypto';

type Env = Record<string, unknown>;

function s(env: Env, key: string): string {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

export function stagingMode(env: Env): boolean {
  return s(env, 'STAGING_MODE').toLowerCase() === 'true';
}

const FAKE_PROVIDERS = new Set(['', 'sandbox', 'disabled']);
const REAL_GATEWAY_KEYS = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'CASHFREE_APP_ID', 'CASHFREE_SECRET_KEY'];

/** Settings that must never sit next to STAGING_MODE=true (empty = fine). */
export function stagingConflicts(env: Env): string[] {
  if (!stagingMode(env)) return [];
  const problems: string[] = [];
  const provider = s(env, 'PAYMENT_PROVIDER').toLowerCase();
  if (!FAKE_PROVIDERS.has(provider)) {
    problems.push(`STAGING_MODE=true cannot run with PAYMENT_PROVIDER=${provider}: staging takes fake payments only`);
  }
  for (const key of REAL_GATEWAY_KEYS) {
    if (s(env, key)) problems.push(`STAGING_MODE=true cannot run with ${key} set: remove the real gateway keys from staging`);
  }
  return problems;
}

/** The sandbox signing secret on staging: the set one, or one derived from JWT_ACCESS_SECRET. */
export function stagingSandboxSecret(env: Env): string {
  const set = s(env, 'SANDBOX_PAYMENT_SECRET');
  if (set && set !== 'sandbox_dev_secret') return set;
  const base = s(env, 'JWT_ACCESS_SECRET');
  if (!base) throw new Error('STAGING_MODE=true needs JWT_ACCESS_SECRET (the sandbox secret is derived from it)');
  return createHmac('sha256', base).update('ezyhotels:staging:sandbox-payments').digest('hex');
}

/** The staging portal and website, which a staging server always lets in (CORS). */
export const STAGING_WEB_ORIGINS = ['https://ezyhotels-portal.netlify.app', 'https://ezyhotelweb.vercel.app'] as const;

/** ALLOWED_ORIGINS, plus the staging portal and website when STAGING_MODE=true. */
export function corsOrigins(env: Env): string[] {
  const listed = s(env, 'ALLOWED_ORIGINS').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter((o) => o.length > 0);
  return [...new Set(stagingMode(env) ? [...listed, ...STAGING_WEB_ORIGINS] : listed)];
}
