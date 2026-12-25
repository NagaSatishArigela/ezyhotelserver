import { GlobalRole, PrismaClient, UserStatus } from '@prisma/client'
import * as bcrypt from 'bcrypt'
import { assertNotProduction, requiredSeedPassword } from '../src/common/seed/seed-guard'

const prisma = new PrismaClient()

async function upsertUser(
  email: string, phone: string, name: string,
  role: GlobalRole, hash: string
) {
  // Try email-based upsert; if phone conflicts, update the existing record
  try {
    return await prisma.user.upsert({
      where: { email },
      update: { name, passwordHash: hash, globalRole: role, status: UserStatus.active },
      create: { name, phone, email, passwordHash: hash, globalRole: role, isPhoneVerified: true, isEmailVerified: true, status: UserStatus.active },
    })
  } catch (err: unknown) {
    if ((err as { code?: string }).code === 'P2002') {
      // Phone conflict — update by phone instead
      return prisma.user.update({ where: { phone }, data: { name, email, passwordHash: hash, globalRole: role } })
    }
    throw err
  }
}

async function main() {
  // Guards (security review H4): never in production (no override), and no
  // built-in passwords — every demo account's password is set via its SEED_*
  // variable. All are checked before anything is written.
  assertNotProduction('prisma/seed.ts')
  const adminPassword = requiredSeedPassword('SEED_ADMIN_PASSWORD')
  const ownerPassword = requiredSeedPassword('SEED_OWNER_PASSWORD')
  const supportPassword = requiredSeedPassword('SEED_SUPPORT_PASSWORD')

  console.log('🌱 Seeding EzyHotels database…')

  // Email, name and phone of the super admin may come from env; the password
  // always does (no built-in default).
  const adminEmail = process.env.SEED_ADMIN_EMAIL ?? 'superadmin@ezyhotels.com'
  const adminName = process.env.SEED_ADMIN_NAME ?? 'Super Admin'
  const adminPhone = process.env.SEED_ADMIN_PHONE ?? '9000000001'
  const hash = await bcrypt.hash(adminPassword, 12)

  const superAdmin = await upsertUser(adminEmail, adminPhone, adminName, GlobalRole.SUPER_ADMIN, hash)
  console.log('  ✅ Super admin:', superAdmin.email)

  const admin = await upsertUser('admin@ezyhotels.com', '9000000002', 'Platform Admin', GlobalRole.ADMIN, hash)
  console.log('  ✅ Admin:', admin.email)

  const ownerHash = await bcrypt.hash(ownerPassword, 12)
  const owner = await upsertUser('owner@ezyhotels.com', '9000000003', 'Demo Owner', GlobalRole.USER, ownerHash)
  console.log('  ✅ Demo owner:', owner.email)

  const supportHash = await bcrypt.hash(supportPassword, 12)
  const support = await upsertUser('support@ezyhotels.com', '9000000004', 'Support Agent', GlobalRole.SUPPORT, supportHash)
  console.log('  ✅ Support agent:', support.email)

  // ── Sample support tickets (real rows raised by the demo owner) ──
  if ((await prisma.supportTicket.count()) === 0) {
    await prisma.supportTicket.createMany({
      data: [
        {
          subject: 'Payout for last week not received',
          description: 'My D+1 settlement for last week has not landed in my HDFC account yet. Booking ref PPH-B-1234.',
          priority: 'high',
          category: 'Payouts',
          raisedByUserId: owner.id,
        },
        {
          subject: 'How do I update my hourly pricing?',
          description: 'I want to raise my AC room hourly rate for the weekend. Where can I do that in the portal?',
          category: 'Onboarding',
          raisedByUserId: owner.id,
        },
      ],
    })
    console.log('  ✅ Seeded 2 sample support tickets')
  }

  // ── Platform settings (singleton) ──────────────────────────────
  await prisma.platformSettings.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      commissionPct: 12,
      tdsPct: 1,
      payoutDayOfWeek: 1,       // Monday
      minBookingHours: 2,
      maxBookingHours: 24,
      cancellationWindowHours: 1,
    },
  })
  console.log('  ✅ Platform settings (commission 12%, TDS 1%)')

  console.log('\n🎉 Seed complete!')
  console.log('\nAccounts (passwords are the ones you set in SEED_ADMIN_PASSWORD / SEED_OWNER_PASSWORD / SEED_SUPPORT_PASSWORD):')
  console.log('  Super Admin  superadmin@ezyhotels.com')
  console.log('  Admin        admin@ezyhotels.com')
  console.log('  Owner        owner@ezyhotels.com')
  console.log('  Support      support@ezyhotels.com')
}

main()
  .catch((e) => { console.error(e); process.exit(1) })
  .finally(() => prisma.$disconnect())
