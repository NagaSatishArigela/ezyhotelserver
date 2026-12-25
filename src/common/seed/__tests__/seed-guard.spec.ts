import { SeedGuardError, assertNotProduction, requiredSeedPassword } from '../seed-guard';

describe('seed guard (H4)', () => {
  it('refuses production, with no override', () => {
    expect(() => assertNotProduction('seed.ts', { NODE_ENV: 'production', ALLOW_PROD_SEED: 'true' })).toThrow(SeedGuardError);
    expect(() => assertNotProduction('seed.ts', { NODE_ENV: ' Production ' })).toThrow(/Refusing to run seed.ts/);
    expect(() => assertNotProduction('seed.ts', { NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertNotProduction('seed.ts', {})).not.toThrow();
  });

  it('needs an explicit, non-trivial password per account (no defaults)', () => {
    expect(() => requiredSeedPassword('SEED_ADMIN_PASSWORD', {})).toThrow(/Set SEED_ADMIN_PASSWORD/);
    expect(() => requiredSeedPassword('SEED_ADMIN_PASSWORD', { SEED_ADMIN_PASSWORD: '   ' })).toThrow(/Set SEED_ADMIN_PASSWORD/);
    expect(() => requiredSeedPassword('SEED_ADMIN_PASSWORD', { SEED_ADMIN_PASSWORD: 'short1' })).toThrow(/at least 10/);
    expect(() => requiredSeedPassword('SEED_ADMIN_PASSWORD', { SEED_ADMIN_PASSWORD: 'onlyletterslong' })).toThrow(/letters and digits/);
    expect(requiredSeedPassword('SEED_ADMIN_PASSWORD', { SEED_ADMIN_PASSWORD: 'a-long-pass-42' })).toBe('a-long-pass-42');
  });
});
