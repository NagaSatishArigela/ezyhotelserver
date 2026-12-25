/**
 * Guards for the prisma/seed*.ts scripts (security review H4). Pure: no
 * Prisma, so they are unit-tested and the seed scripts import them with a
 * relative path.
 *
 * - Seeds never run in production (no override): a real environment
 *   provisions its first super-admin out-of-band.
 * - Demo passwords are never hard-coded: each account's password must be set
 *   explicitly through its SEED_* variable.
 */

export const MIN_SEED_PASSWORD_LENGTH = 10;

export class SeedGuardError extends Error {}

type Env = Record<string, string | undefined>;

export function assertNotProduction(script: string, env: Env = process.env): void {
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
    throw new SeedGuardError(`Refusing to run ${script} with NODE_ENV=production. Seeds are for development and test databases only.`);
  }
}

/** The password from `name`, or a SeedGuardError explaining what to set. */
export function requiredSeedPassword(name: string, env: Env = process.env): string {
  const value = env[name];
  if (!value || value.trim().length === 0) {
    throw new SeedGuardError(`Set ${name} to the password for this demo account (no default is built in).`);
  }
  if (value.length < MIN_SEED_PASSWORD_LENGTH || !/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    throw new SeedGuardError(`${name} must be at least ${MIN_SEED_PASSWORD_LENGTH} characters with letters and digits.`);
  }
  return value;
}
