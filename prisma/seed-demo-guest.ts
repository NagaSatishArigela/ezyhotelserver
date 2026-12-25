import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { assertNotProduction, requiredSeedPassword } from '../src/common/seed/seed-guard';

const prisma = new PrismaClient();

async function main() {
  // Security review H4: never in production; the password comes from the env.
  assertNotProduction('prisma/seed-demo-guest.ts');
  const password = requiredSeedPassword('SEED_GUEST_PASSWORD');
  const email = 'demo.guest@payperhour.test';
  const phone = '9876500001';
  const passwordHash = await bcrypt.hash(password, 10);

  const user = await prisma.user.upsert({
    where: { email },
    update: {},
    create: {
      email,
      phone,
      passwordHash,
      isPhoneVerified: true,
      isEmailVerified: true,
      status: 'active',
    },
  });

  console.log('Seeded demo guest:', { userId: user.id, email, password: '(SEED_GUEST_PASSWORD)' });
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
