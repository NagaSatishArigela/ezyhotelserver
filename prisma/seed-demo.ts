/**
 * Demo data for a local or demo server, so the team can try every role:
 *
 *   SEED_DEMO_PASSWORD=... DEMO_API_URL=http://localhost:4000 npm run seed:demo
 *
 * Every demo account below gets SEED_DEMO_PASSWORD. A staging server needs
 * none of this: with STAGING_MODE=true it builds the same data at start-up
 * and the portal offers one-tap demo sign-ins. Never run this against
 * production: it refuses NODE_ENV=production.
 */
import { PrismaClient, UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { assertNotProduction, requiredSeedPassword } from '../src/common/seed/seed-guard';
import { DEMO_ACCOUNTS, DemoKey, buildDemoHotels, demoApi } from '../src/modules/demo/demo-data';

export { DEMO_ACCOUNTS };

const prisma = new PrismaClient();
const call = demoApi(process.env.DEMO_API_URL ?? 'http://localhost:4000');

async function upsertUser(key: DemoKey, hash: string) {
  const a = DEMO_ACCOUNTS[key];
  const data = { name: a.name, passwordHash: hash, globalRole: a.role, status: UserStatus.active, isEmailVerified: true, isPhoneVerified: true };
  const byEmail = await prisma.user.findUnique({ where: { email: a.email } });
  if (byEmail) return prisma.user.update({ where: { id: byEmail.id }, data });
  const byPhone = await prisma.user.findUnique({ where: { phone: a.phone } });
  if (byPhone) return prisma.user.update({ where: { id: byPhone.id }, data: { ...data, email: a.email } });
  return prisma.user.create({ data: { ...data, email: a.email, phone: a.phone } });
}

async function main() {
  assertNotProduction('prisma/seed-demo.ts');
  const password = requiredSeedPassword('SEED_DEMO_PASSWORD');
  const hash = await bcrypt.hash(password, 12);

  const users = {} as Record<DemoKey, { id: string }>;
  for (const key of Object.keys(DEMO_ACCOUNTS) as DemoKey[]) users[key] = await upsertUser(key, hash);
  console.log('Demo accounts ready:', Object.values(DEMO_ACCOUNTS).map((a) => a.email).join(', '));

  const tokenFor = async (key: DemoKey) =>
    (await call<{ tokens: { accessToken: string } }>('POST', '/auth/login', { email: DEMO_ACCOUNTS[key].email, password })).tokens.accessToken;

  const hotels = await buildDemoHotels({ prisma, call, tokenFor, users, log: (m) => console.warn(m) });
  console.log('Demo hotels ready:', hotels);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
