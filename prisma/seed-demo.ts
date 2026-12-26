/**
 * Demo data for a demo or staging server, so the team can try every role:
 *
 *   SEED_DEMO_PASSWORD=... DEMO_API_URL=https://staging-api.example npm run seed:demo
 *
 * Every demo account below gets SEED_DEMO_PASSWORD. Build the demo portal
 * with VITE_DEMO_LOGINS=true and the same VITE_DEMO_PASSWORD for one-tap
 * sign-ins. Never run this against production: it refuses NODE_ENV=production,
 * and the demo password ends up in the demo portal's public bundle.
 *
 * Hotels are built through the real API (the same steps, uploads and review
 * the portal uses), so the server must be running at DEMO_API_URL with
 * sandbox payments and object storage. Idempotent: a second run reuses what
 * is there.
 */
import { GlobalRole, PrismaClient, PropertyRole, UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { assertNotProduction, requiredSeedPassword } from '../src/common/seed/seed-guard';

const prisma = new PrismaClient();
const API = (process.env.DEMO_API_URL ?? 'http://localhost:4000').replace(/\/$/, '');

export const DEMO_ACCOUNTS = {
  superadmin: { email: 'superadmin@ezyhotels.com', phone: '9000000001', name: 'Super Admin', role: GlobalRole.SUPER_ADMIN },
  admin: { email: 'admin@ezyhotels.com', phone: '9000000002', name: 'Platform Admin', role: GlobalRole.ADMIN },
  owner: { email: 'owner@ezyhotels.com', phone: '9000000003', name: 'Demo Owner', role: GlobalRole.USER },
  support: { email: 'support@ezyhotels.com', phone: '9000000004', name: 'Support Agent', role: GlobalRole.SUPPORT },
  manager: { email: 'manager@ezyhotels.com', phone: '9000000005', name: 'Demo Manager', role: GlobalRole.USER },
  staff: { email: 'frontdesk@ezyhotels.com', phone: '9000000006', name: 'Front Desk', role: GlobalRole.USER },
  applicant: { email: 'newhotel@ezyhotels.com', phone: '9000000007', name: 'New Hotel Owner', role: GlobalRole.USER },
  guest: { email: 'guest@ezyhotels.com', phone: '9000000008', name: 'Demo Guest', role: GlobalRole.USER },
} as const;

type Key = keyof typeof DEMO_ACCOUNTS;

class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function call<T = unknown>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, `${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return json as T;
}

async function login(key: Key, password: string): Promise<string> {
  // The server allows a few logins a minute per address: wait and retry.
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await call<{ tokens: { accessToken: string } }>('POST', '/auth/login', { email: DEMO_ACCOUNTS[key].email, password });
      return r.tokens.accessToken;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 429 || attempt >= 6) throw e;
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
}

async function upsertUser(key: Key, hash: string) {
  const a = DEMO_ACCOUNTS[key];
  const data = { name: a.name, passwordHash: hash, globalRole: a.role, status: UserStatus.active, isEmailVerified: true, isPhoneVerified: true };
  const byEmail = await prisma.user.findUnique({ where: { email: a.email } });
  if (byEmail) return prisma.user.update({ where: { id: byEmail.id }, data });
  const byPhone = await prisma.user.findUnique({ where: { phone: a.phone } });
  if (byPhone) return prisma.user.update({ where: { id: byPhone.id }, data: { ...data, email: a.email } });
  return prisma.user.create({ data: { ...data, email: a.email, phone: a.phone } });
}

// ── The onboarding steps, exactly as the portal sends them ──────────────

const PHOTOS = ['exterior', 'room', 'reception', 'washroom', 'common'];
const photoUrl = (seed: string, i: number) => `https://picsum.photos/seed/${seed}-${i}/1200/800.jpg`;
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const DOCUMENT_TYPES = ['pan_card', 'id_proof', 'rental_agreement', 'cancelled_cheque', 'fire_safety_cert'];

interface HotelPlan {
  name: string;
  seed: string;
  owner: { first: string; last: string };
  address: { line1: string; line2: string; city: string; state: string; pincode: string; lat: number; lng: number };
  rooms: { type: string; count: number; hourlyRate: number; fulldayRate: number; maxOccupancy: number }[];
}

const LIVE_HOTEL: HotelPlan = {
  name: 'EzyHotels Demo Residency',
  seed: 'ezy-residency',
  owner: { first: 'Demo', last: 'Owner' },
  address: { line1: '12 Beach Road', line2: 'Near RK Beach', city: 'Visakhapatnam', state: 'Andhra Pradesh', pincode: '530017', lat: 17.7231, lng: 83.3013 },
  rooms: [
    { type: 'ac', count: 12, hourlyRate: 400, fulldayRate: 2400, maxOccupancy: 2 },
    { type: 'nonac', count: 10, hourlyRate: 250, fulldayRate: 1500, maxOccupancy: 2 },
    { type: 'suite', count: 4, hourlyRate: 900, fulldayRate: 5400, maxOccupancy: 3 },
  ],
};

const REVIEW_HOTEL: HotelPlan = {
  name: 'Demo Residency Annex',
  seed: 'ezy-annex',
  owner: { first: 'Demo', last: 'Owner' },
  address: { line1: '4 Siripuram Junction', line2: 'Opposite VUDA Park', city: 'Visakhapatnam', state: 'Andhra Pradesh', pincode: '530003', lat: 17.7196, lng: 83.3165 },
  rooms: [{ type: 'ac', count: 8, hourlyRate: 350, fulldayRate: 2100, maxOccupancy: 2 }],
};

const REVISION_HOTEL: HotelPlan = {
  name: 'Hilltop Inn Araku',
  seed: 'ezy-hilltop',
  owner: { first: 'New', last: 'Owner' },
  address: { line1: 'Main Road, Araku Valley', line2: 'Near Tribal Museum', city: 'Araku Valley', state: 'Andhra Pradesh', pincode: '531149', lat: 18.3273, lng: 82.8775 },
  rooms: [
    { type: 'ac', count: 6, hourlyRate: 300, fulldayRate: 1800, maxOccupancy: 2 },
    { type: 'dorm', count: 10, hourlyRate: 100, fulldayRate: 600, maxOccupancy: 1 },
  ],
};

async function uploadDocument(propertyId: string, token: string): Promise<string> {
  const grant = await call<{ uploadUrl: string; url: string }>('POST', '/uploads/presign', {
    kind: 'document', propertyId, fileName: 'demo-document.pdf', contentType: 'application/pdf', size: PDF.byteLength,
  }, token);
  const put = await fetch(grant.uploadUrl, { method: 'PUT', headers: { 'content-type': 'application/pdf' }, body: PDF });
  if (!put.ok) throw new Error(`Document upload failed: ${put.status}`);
  return grant.url;
}

async function apply(plan: HotelPlan, token: string): Promise<{ id: string; status: string }> {
  const mine = await call<{ id: string; name: string; status: string }[]>('GET', '/me/properties', undefined, token);
  const found = mine.find((p) => p.name === plan.name);
  if (found && found.status !== 'draft') return found;
  const id = found?.id ?? (await call<{ propertyId: string }>('POST', '/properties/draft', {}, token)).propertyId;
  await call('PATCH', `/properties/${id}/step/1`, {
    propertyName: plan.name, propertyType: 'hotel', bookingPolicy: 'both', businessEntity: 'individual',
    ownerFirstName: plan.owner.first, ownerLastName: plan.owner.last, category: 'mid',
    description: 'Clean, friendly rooms by the hour or the day. Demo hotel for trying EzyHotels.',
    receptionMobile: '9876500001',
  }, token);
  const a = plan.address;
  await call('PATCH', `/properties/${id}/step/2`, {
    latitude: a.lat, longitude: a.lng, addressLine1: a.line1, addressLine2: a.line2, pincode: a.pincode, city: a.city, state: a.state,
  }, token);
  await call('PATCH', `/properties/${id}/step/3`, {
    rooms: plan.rooms, minBookingHours: 2, defaultCheckinTime: '12:00', defaultCheckoutTime: '11:00',
    amenities: ['WiFi', 'AC', 'Parking', 'TV'],
    houseRules: {
      couple_friendly: 'yes', pet_friendly: 'no', party_allowed: 'no', alcohol_allowed: 'no',
      smoking_allowed: 'no', bachelor_groups: 'yes', id_proof_required: 'yes', outside_food: 'yes',
    },
  }, token);
  await call('PATCH', `/properties/${id}/step/4`, {
    photos: PHOTOS.map((category, i) => ({ category, url: photoUrl(plan.seed, i), isPrimary: i === 0, sortOrder: i })),
  }, token);
  const documents = [];
  for (const type of DOCUMENT_TYPES) documents.push({ type, url: await uploadDocument(id, token) });
  await call('PATCH', `/properties/${id}/step/5`, {
    legalBusinessName: `${plan.owner.first} ${plan.owner.last}`, pan: 'ABCPD1234E', bankAccountNumber: '123456789012',
    ifsc: 'HDFC0001234', accountHolderName: `${plan.owner.first} ${plan.owner.last}`, tcAccepted: true, formCAcknowledged: true, documents,
  }, token);
  await call('POST', `/properties/${id}/submit`, {}, token);
  return { id, status: 'pending_review' };
}

function nextSlot(leadMin: number): string {
  const t = new Date(Date.now() + leadMin * 60_000);
  t.setUTCSeconds(0, 0);
  const m = t.getUTCMinutes();
  t.setUTCMinutes(m === 0 || m === 30 ? m : m < 30 ? 30 : 60);
  return t.toISOString();
}

async function paidBooking(guest: string, propertyId: string, roomTypeId: string, leadMin: number, hours: number, name: string) {
  const b = await call<{ id: string }>('POST', '/bookings', {
    propertyId, roomTypeId, checkInAt: nextSlot(leadMin), durationHours: hours, guestCount: 1, guestName: name, guestPhone: '9876500002',
  }, guest);
  const order = await call<{ orderId: string }>('POST', `/bookings/${b.id}/payment/order`, {}, guest);
  const sim = await call<{ paymentId: string; signature: string }>('POST', `/bookings/${b.id}/payment/simulate`, { orderId: order.orderId }, guest);
  await call('POST', `/bookings/${b.id}/payment/verify`, { orderId: order.orderId, ...sim }, guest);
}

async function main() {
  assertNotProduction('prisma/seed-demo.ts');
  const password = requiredSeedPassword('SEED_DEMO_PASSWORD');
  const hash = await bcrypt.hash(password, 12);

  const users = {} as Record<Key, { id: string }>;
  for (const key of Object.keys(DEMO_ACCOUNTS) as Key[]) users[key] = await upsertUser(key, hash);
  console.log('Demo accounts ready:', Object.values(DEMO_ACCOUNTS).map((a) => a.email).join(', '));

  const admin = await login('admin', password);
  const owner = await login('owner', password);
  const applicant = await login('applicant', password);
  const guest = await login('guest', password);

  // 1. A live hotel for the owner, manager and front desk.
  const live = await apply(LIVE_HOTEL, owner);
  if (live.status === 'pending_review') await call('POST', `/admin/properties/${live.id}/approve`, {}, admin);
  await call('PATCH', `/properties/${live.id}/settings`, { nightDesk: true }, owner);
  for (const [key, role] of [['manager', PropertyRole.MANAGER], ['staff', PropertyRole.STAFF]] as const) {
    await prisma.userPropertyRole.upsert({
      where: { userId_propertyId: { userId: users[key].id, propertyId: live.id } },
      update: { role },
      create: { userId: users[key].id, propertyId: live.id, role },
    });
  }

  // A few paid app bookings coming up, for the desk board and the owner's lists.
  const upcoming = await prisma.booking.count({ where: { propertyId: live.id, checkInAt: { gt: new Date() } } });
  if (upcoming < 3) {
    const rooms = await call<{ id: string; type: string }[]>('GET', `/properties/${live.id}/rooms`, undefined, owner);
    const byType = Object.fromEntries(rooms.map((r) => [r.type, r.id]));
    const plan: [string, number, number, string][] = [
      ['ac', 30, 3, 'Ravi Kumar'], ['nonac', 90, 2, 'Priya Sharma'], ['suite', 180, 4, 'Arjun Reddy'], ['ac', 240, 24, 'Meena Iyer'],
    ];
    for (const [type, lead, hours, name] of plan) {
      try {
        await paidBooking(guest, live.id, byType[type], lead, hours, name);
      } catch (e) {
        console.warn('A demo booking was skipped:', e instanceof Error ? e.message : e);
      }
    }
  }

  // 2. A second hotel from the same owner, waiting for review with its photos and documents.
  const review = await apply(REVIEW_HOTEL, owner);

  // 3. A new owner's application that the reviewer sent back with changes.
  const revision = await apply(REVISION_HOTEL, applicant);
  if (revision.status === 'pending_review') {
    await call('POST', `/admin/properties/${revision.id}/request-revision`, {
      items: [
        { field: 'Photos', reason: 'Please add a clearer photo of the reception desk.' },
        { field: 'Description', reason: 'Mention how far the hotel is from Araku bus stand.' },
      ],
    }, admin);
  }

  console.log('Demo hotels ready:', { live: live.id, waitingForReview: review.id, sentBackWithChanges: revision.id });
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
