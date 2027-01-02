/**
 * Demo accounts and hotels for a staging or demo server, so the team can try
 * every role. Built through the real API (the same onboarding steps, uploads,
 * review and checkout the portal and website use), so a broken flow shows up
 * here too. Idempotent: running it again reuses what is there.
 *
 * Used at start-up in staging mode (DemoSeedService) and by
 * `npm run seed:demo` for a local server.
 */
import { GlobalRole, PrismaClient, PropertyRole } from '@prisma/client';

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

export type DemoKey = keyof typeof DEMO_ACCOUNTS;

/** The roles the portal offers as one-tap sign-ins, in order. */
export const DEMO_PORTAL_ROLES: readonly { key: DemoKey; role: string; what: string }[] = [
  { key: 'owner', role: 'Hotel owner', what: 'Live hotel: prices, bookings, payouts, team' },
  { key: 'manager', role: 'Manager', what: 'Front desk board, check-ins, walk-ins, rooms' },
  { key: 'staff', role: 'Front desk staff', what: 'Check-ins and walk-ins only' },
  { key: 'applicant', role: 'New hotel owner', what: 'Application sent back with changes to make' },
  { key: 'admin', role: 'Admin', what: 'Review new hotels, bookings, disputes' },
  { key: 'support', role: 'Support', what: 'Tickets from hotels and guests' },
  { key: 'superadmin', role: 'Super admin', what: 'Commission, festival dates, settings, everything' },
];

export class DemoApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type DemoCall = <T = unknown>(method: string, path: string, body?: unknown, token?: string) => Promise<T>;

export function demoApi(baseUrl: string): DemoCall {
  const base = baseUrl.replace(/\/$/, '');
  return async <T,>(method: string, path: string, body?: unknown, token?: string): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      // The API rate-limits by address: wait and retry rather than fail.
      if (res.status === 429 && attempt < 6) {
        await new Promise((r) => setTimeout(r, 15_000));
        continue;
      }
      if (!res.ok) throw new DemoApiError(res.status, `${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
      return (text ? JSON.parse(text) : undefined) as T;
    }
  };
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
  address: { line1: string; line2: string; city: string; state: string; pincode: string; lat: number; lng: number; landmark?: string };
  rooms: { type: string; count: number; hourlyRate: number; fulldayRate: number; maxOccupancy: number }[];
  /** Owner settings applied once the hotel is live (portal Settings page). */
  settings?: {
    minBookingHours?: number;
    cleaningBufferMinutes?: number;
    couplesWelcome?: boolean;
    localIdAccepted?: boolean;
    nightDesk?: boolean;
  };
}

const LIVE_HOTEL: HotelPlan = {
  name: 'EzyHotels Demo Residency',
  seed: 'ezy-residency',
  owner: { first: 'Demo', last: 'Owner' },
  address: { line1: '12 Beach Road', line2: 'Near RK Beach', city: 'Visakhapatnam', state: 'Andhra Pradesh', pincode: '530017', lat: 17.7231, lng: 83.3013, landmark: 'RK Beach' },
  rooms: [
    { type: 'ac', count: 12, hourlyRate: 400, fulldayRate: 2400, maxOccupancy: 2 },
    { type: 'nonac', count: 10, hourlyRate: 250, fulldayRate: 1500, maxOccupancy: 2 },
    { type: 'suite', count: 4, hourlyRate: 900, fulldayRate: 5400, maxOccupancy: 3 },
  ],
};

/**
 * More live demo hotels, so the guest website's results page shows a real
 * mix: different minimum stays, cleaning times, couples and ID policies.
 */
const LISTED_HOTELS: HotelPlan[] = [
  {
    name: 'Demo Siripuram Stay',
    seed: 'ezy-siripuram',
    owner: { first: 'Demo', last: 'Owner' },
    address: { line1: '8 Waltair Main Road', line2: 'Near Siripuram Junction', city: 'Visakhapatnam', state: 'Andhra Pradesh', pincode: '530003', lat: 17.7205, lng: 83.3158, landmark: 'Siripuram' },
    rooms: [
      { type: 'ac', count: 6, hourlyRate: 300, fulldayRate: 1800, maxOccupancy: 2 },
      { type: 'nonac', count: 4, hourlyRate: 200, fulldayRate: 1200, maxOccupancy: 2 },
    ],
    settings: { minBookingHours: 1, cleaningBufferMinutes: 15, couplesWelcome: true, localIdAccepted: true },
  },
  {
    name: 'Demo Station Rooms',
    seed: 'ezy-station',
    owner: { first: 'Demo', last: 'Owner' },
    address: { line1: '21 Station Road', line2: 'Opposite Railway Station', city: 'Visakhapatnam', state: 'Andhra Pradesh', pincode: '530004', lat: 17.7216, lng: 83.2906, landmark: 'Railway station' },
    rooms: [{ type: 'ac', count: 2, hourlyRate: 250, fulldayRate: 1500, maxOccupancy: 2 }],
    settings: { minBookingHours: 3, cleaningBufferMinutes: 30, couplesWelcome: false, nightDesk: true },
  },
  {
    name: 'Demo MVP Colony Suites',
    seed: 'ezy-mvp',
    owner: { first: 'Demo', last: 'Owner' },
    address: { line1: '5 Sector 4', line2: 'MVP Colony', city: 'Visakhapatnam', state: 'Andhra Pradesh', pincode: '530017', lat: 17.7417, lng: 83.3361, landmark: 'MVP Colony' },
    rooms: [
      { type: 'suite', count: 3, hourlyRate: 600, fulldayRate: 3600, maxOccupancy: 3 },
      { type: 'ac', count: 5, hourlyRate: 350, fulldayRate: 2100, maxOccupancy: 2 },
    ],
    settings: { minBookingHours: 2, cleaningBufferMinutes: 45, couplesWelcome: true },
  },
];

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

async function uploadDocument(call: DemoCall, propertyId: string, token: string): Promise<string> {
  const grant = await call<{ uploadUrl: string; url: string }>('POST', '/uploads/presign', {
    kind: 'document', propertyId, fileName: 'demo-document.pdf', contentType: 'application/pdf', size: PDF.byteLength,
  }, token);
  const put = await fetch(grant.uploadUrl, { method: 'PUT', headers: { 'content-type': 'application/pdf' }, body: PDF });
  if (!put.ok) throw new Error(`Document upload failed: ${put.status}`);
  return grant.url;
}

async function apply(call: DemoCall, plan: HotelPlan, token: string): Promise<{ id: string; status: string }> {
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
    ...(a.landmark ? { landmark: a.landmark } : {}),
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
  for (const type of DOCUMENT_TYPES) documents.push({ type, url: await uploadDocument(call, id, token) });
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

async function paidBooking(call: DemoCall, guest: string, propertyId: string, roomTypeId: string, leadMin: number, hours: number, name: string) {
  const b = await call<{ id: string }>('POST', '/bookings', {
    propertyId, roomTypeId, checkInAt: nextSlot(leadMin), durationHours: hours, guestCount: 1, guestName: name, guestPhone: '9876500002',
  }, guest);
  const order = await call<{ orderId: string }>('POST', `/bookings/${b.id}/payment/order`, {}, guest);
  const sim = await call<{ paymentId: string; signature: string }>('POST', `/bookings/${b.id}/payment/simulate`, { orderId: order.orderId }, guest);
  await call('POST', `/bookings/${b.id}/payment/verify`, { orderId: order.orderId, ...sim }, guest);
}

export interface DemoContext {
  prisma: PrismaClient;
  call: DemoCall;
  /** A signed-in access token for a demo account (its row exists already). */
  tokenFor: (key: DemoKey) => Promise<string>;
  /** Demo user ids by key. */
  users: Record<DemoKey, { id: string }>;
  log: (message: string) => void;
}

/** Builds the three demo hotels, the team roles and a few paid sandbox bookings. */
export async function buildDemoHotels(ctx: DemoContext): Promise<{ live: string; waitingForReview: string; sentBackWithChanges: string }> {
  const { prisma, call, users } = ctx;
  const admin = await ctx.tokenFor('admin');
  const owner = await ctx.tokenFor('owner');
  const applicant = await ctx.tokenFor('applicant');
  const guest = await ctx.tokenFor('guest');

  // 1. A live hotel for the owner, manager and front desk.
  const live = await apply(call, LIVE_HOTEL, owner);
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
        await paidBooking(call, guest, live.id, byType[type], lead, hours, name);
      } catch (e) {
        ctx.log(`A demo booking was skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // More live hotels for the guest website's results page. Settings are the
  // owner's own (the portal's Settings page), so they show on the website.
  for (const plan of LISTED_HOTELS) {
    try {
      const listed = await apply(call, plan, owner);
      if (listed.status === 'pending_review') await call('POST', `/admin/properties/${listed.id}/approve`, {}, admin);
      if (plan.settings) await call('PATCH', `/properties/${listed.id}/settings`, plan.settings, owner);
    } catch (e) {
      ctx.log(`Demo hotel ${plan.name} was skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 2. A second hotel from the same owner, waiting for review with its photos and documents.
  const review = await apply(call, REVIEW_HOTEL, owner);

  // 3. A new owner's application that the reviewer sent back with changes.
  const revision = await apply(call, REVISION_HOTEL, applicant);
  if (revision.status === 'pending_review') {
    await call('POST', `/admin/properties/${revision.id}/request-revision`, {
      items: [
        { field: 'Photos', reason: 'Please add a clearer photo of the reception desk.' },
        { field: 'Description', reason: 'Mention how far the hotel is from Araku bus stand.' },
      ],
    }, admin);
  }

  return { live: live.id, waitingForReview: review.id, sentBackWithChanges: revision.id };
}
