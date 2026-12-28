import { INestApplication } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BookingSource, BookingStatus, GlobalRole, Property, PropertyRole, RoomType, User } from '@prisma/client';
import { isInHouseRoomClash } from '../src/modules/desk/desk-actions.service';
import { LedgerService } from '../src/modules/finance/ledger.service';
import { onlineRefundLegs } from '../src/modules/finance/refund-legs';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures, MINUTE_MS, errMsg, nextHalfHour } from './utils/m11-fixtures';

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * M11b e2e — fixes from the CTO and security reviews (Dec 25), over real HTTP
 * and the real database. Default room: ₹200/h, ₹1,000/day; GST 5 %.
 */
describe('M11b review fixes (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

  let owner: User;
  let manager: User;
  let staff: User;
  let property: Property;
  let room: RoomType;
  let ownerToken: string;
  let managerToken: string;
  let staffToken: string;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9700000000);
  });

  afterAll(async () => {
    await f?.resetPlatformSettings();
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(f.prisma);
    await f.resetPlatformSettings();
    f.resetCounters();
    owner = await f.createUser({ name: 'Olivia Owner' });
    manager = await f.createUser({ name: 'Manoj Manager' });
    staff = await f.createUser({ name: 'Sita Staff' });
    property = await f.seedProperty(owner);
    await f.addRole(manager, property, PropertyRole.MANAGER);
    await f.addRole(staff, property, PropertyRole.STAFF);
    room = await f.seedRoomType(property.id, { count: 3 });
    ownerToken = await f.tokenFor(owner);
    managerToken = await f.tokenFor(manager);
    staffToken = await f.tokenFor(staff);
  });


  const bk = (id: string, p = '') => `/owner/properties/${property.id}/bookings/${id}${p}`;
  const desk = (p = '') => `/owner/properties/${property.id}/desk${p}`;
  const as = (token: string, method: 'get' | 'post' | 'patch', path: string) =>
    f.http()[method](path).set('Authorization', `Bearer ${token}`);

  describe('booking views (M2, L8, L11, QA #3/#4)', () => {
    it('desk views: managers get no money or misuse flags unless allowed; owners do; never internal ids', async () => {
      const guest = await f.createUser();
      const b = await f.seedBooking(property, room, {
        guestId: guest.id,
        isFlagged: true,
        flagType: 'walk_in_after_app_booking',
        flagNotes: 'Same phone',
        pricingSnapshot: { commissionPct: 15 },
      });
      const m = await as(managerToken, 'get', bk(b.id)).expect(200);
      expect(m.body).toMatchObject({ totalAmountPaise: null, baseAmountPaise: null, platformFeePaise: null, refundAmountPaise: null, isFlagged: false, flagNotes: null, paymentMethod: 'online', amountDuePaise: 0 });
      expect(m.body.pricingSnapshot).toBeUndefined();
      for (const k of ['qrCode', 'guestIdLast4Encrypted', 'guestId', 'ownerId', 'createdByUserId', 'checkedInByUserId', 'checkedOutByUserId']) {
        expect(m.body[k]).toBeUndefined();
      }
      expect(m.body.allowedActions).toEqual(expect.arrayContaining(['note']));
      const list = await as(managerToken, 'get', `/owner/properties/${property.id}/bookings`).expect(200);
      expect(list.body.items[0].totalAmountPaise).toBeNull();
      expect(list.body.items[0].qrCode).toBeUndefined();

      const o = await as(ownerToken, 'get', bk(b.id)).expect(200);
      expect(o.body).toMatchObject({ totalAmountPaise: b.totalAmountPaise, isFlagged: true, flagType: 'walk_in_after_app_booking' });
      expect(o.body.pricingSnapshot).toEqual({ commissionPct: 15 });

      await f.prisma.property.update({ where: { id: property.id }, data: { managersSeeRevenue: true } });
      const m2 = await as(managerToken, 'get', bk(b.id)).expect(200);
      expect(m2.body.totalAmountPaise).toBe(b.totalAmountPaise);
      expect(m2.body.flagNotes).toBeNull();
    });

    it('GET /bookings/:id and /me/bookings: explicit fields; only the guest gets the QR', async () => {
      const guest = await f.createUser();
      const b = await f.seedBooking(property, room, { guestId: guest.id, checkedInByUserId: manager.id, createdByUserId: manager.id });
      const guestToken = await f.tokenFor(guest);
      const g = await as(guestToken, 'get', `/bookings/${b.id}`).expect(200);
      expect(g.body.qrCode).toBe(b.qrCode);
      for (const k of ['guestIdLast4Encrypted', 'isFlagged', 'flagType', 'flagNotes', 'createdByUserId', 'checkedInByUserId', 'checkedOutByUserId', 'ownerId', 'platformFeePaise', 'pricingSnapshot']) {
        expect(g.body[k]).toBeUndefined();
      }
      const mine = await as(guestToken, 'get', '/me/bookings').expect(200);
      expect(mine.body.items[0].ownerId).toBeUndefined();
      expect(mine.body.items[0].guestIdLast4Encrypted).toBeUndefined();
      const ownerGet = await as(ownerToken, 'get', `/bookings/${b.id}`).expect(200);
      expect(ownerGet.body.qrCode).toBeUndefined();
    });

    it('desk today returns requireGuestId, minBookingHours, maxStayHours; timeline has outOfOrderReason', async () => {
      await f.prisma.roomType.update({ where: { id: room.id }, data: { outOfOrderCount: 1, outOfOrderReason: 'AC repair' } });
      const t = await as(managerToken, 'get', desk('/today')).expect(200);
      expect(t.body).toMatchObject({ requireGuestId: property.requireGuestId, minBookingHours: 3, maxStayHours: 168 });
      const tl = await as(managerToken, 'get', desk('/timeline')).expect(200);
      expect(tl.body.roomTypes[0]).toMatchObject({ outOfOrder: 1, outOfOrderReason: 'AC repair' });
      const fr = await as(managerToken, 'get', desk('/free-rooms?hours=3')).expect(200);
      expect(fr.body[0]).toMatchObject({ minHours: 3, maxHours: 168 });
    });
  });

  const walkIn = (o: Record<string, unknown> = {}) => ({
    roomTypeId: room.id,
    hours: 3,
    guestName: 'Walk In Guest',
    guestPhone: '9811122233',
    guestCount: 1,
    guestIdType: 'aadhaar',
    guestIdLast4: '4321',
    nationality: 'Indian',
    idSeen: true,
    roomNumber: '201',
    payment: { method: 'cash' },
    ...o,
  });

  async function appBooking(checkInAt: Date, hours = 3, rt: RoomType = room) {
    const guest = await f.createUser();
    const token = await f.tokenFor(guest);
    const created = await as(token, 'post', '/bookings')
      .send({ propertyId: property.id, roomTypeId: rt.id, checkInAt: checkInAt.toISOString(), durationHours: hours, guestCount: 1 })
      .expect(201);
    await f.payAndConfirm(created.body.id, token);
    return { id: created.body.id as string, guest, token };
  }

  describe('money actions (security H2)', () => {
    it('staff never cancel; a manager only before check-in (app) or within 15 min (walk-in); the owner anytime; refunds notify the owner', async () => {
      const soon = await appBooking(nextHalfHour(180));
      expect(errMsg(await as(staffToken, 'post', bk(soon.id, '/cancel')).send({ reason: 'Guest asked to cancel' }).expect(403))).toMatch(/Only the owner or a manager/);
      const staffView = await as(staffToken, 'get', bk(soon.id)).expect(200);
      expect(staffView.body).toMatchObject({ canCancel: false });
      expect(staffView.body.allowedActions).not.toContain('cancel');
      expect((await as(managerToken, 'get', bk(soon.id)).expect(200)).body.canCancel).toBe(true);
      await as(managerToken, 'post', bk(soon.id, '/cancel')).send({ reason: 'Guest asked to cancel' }).expect(200);
      const n = await waitFor(() => f.prisma.notification.findFirst({ where: { ownerId: owner.id, title: 'Refund issued' } }));
      expect(n.body).toContain('Manoj Manager (manager)');

      // Past its check-in time: only the owner.
      const late = await appBooking(nextHalfHour(60));
      await f.prisma.booking.update({ where: { id: late.id }, data: { checkInAt: new Date(Date.now() - 5 * MINUTE_MS) } });
      expect(errMsg(await as(managerToken, 'post', bk(late.id, '/cancel')).send({ reason: 'Guest asked to cancel' }).expect(403))).toMatch(/before its check-in time/);
      await as(ownerToken, 'post', bk(late.id, '/cancel')).send({ reason: 'Guest asked to cancel' }).expect(200);

      // Walk-ins: a manager within 15 minutes of creating it, then only the owner.
      const w1 = await as(managerToken, 'post', desk('/walk-ins')).send(walkIn()).expect(201);
      await as(managerToken, 'post', bk(w1.body.id, '/cancel')).send({ reason: 'Typed the wrong room' }).expect(200);
      const w2 = await as(managerToken, 'post', desk('/walk-ins')).send(walkIn({ roomNumber: '202' })).expect(201);
      await f.prisma.booking.update({ where: { id: w2.body.id }, data: { createdAt: new Date(Date.now() - 20 * MINUTE_MS) } });
      expect(errMsg(await as(managerToken, 'post', bk(w2.body.id, '/cancel')).send({ reason: 'Guest changed plans' }).expect(403))).toMatch(/within 15 minutes/);
      await as(ownerToken, 'post', bk(w2.body.id, '/cancel')).send({ reason: 'Guest changed plans' }).expect(200);
      await waitFor(async () => (await f.prisma.notification.count({ where: { ownerId: owner.id, title: 'Refund issued' } })) >= 4);
    });

    it('staff = manager for everything else (walk-in, notes)', async () => {
      const w = await as(staffToken, 'post', desk('/walk-ins')).send(walkIn()).expect(201);
      await as(staffToken, 'post', bk(w.body.id, '/notes')).send({ category: 'request', text: 'Extra towels please' }).expect(201);
    });
  });

  describe('amount due and desk collect (items 1–2)', () => {
    it('admin extension → amountDuePaise on desk views → collect at the desk clears it and records the payment + ledger', async () => {
      const admin = await f.createUser({ globalRole: GlobalRole.ADMIN });
      const adminToken = await f.tokenFor(admin);
      const b = await f.seedBooking(property, room, { status: BookingStatus.checked_in, roomNumber: '101', pricingSnapshot: { hourlyRatePaise: 20_000, fulldayRatePaise: 100_000 } });
      const q = await as(adminToken, 'post', `/admin/bookings/${b.id}/extend/quote`).send({ hours: 1 }).expect(200);
      // 3 h → 4 h at ₹200/h: ₹200 + 5 % GST.
      expect(q.body).toMatchObject({ hoursAdded: 1, amountPaise: 20_000, gstPaise: 1_000, amountDuePaise: 21_000, available: true });
      await as(adminToken, 'post', `/admin/bookings/${b.id}/extend`).send({ hours: 1, reasonText: 'Desk was offline' }).expect(201);
      await as(adminToken, 'post', `/admin/bookings/${b.id}/extend`).send({ hours: 1, newCheckOutAt: new Date().toISOString(), reasonText: 'Old body shape' }).expect(400);

      const before = await as(staffToken, 'get', bk(b.id)).expect(200);
      expect(before.body).toMatchObject({ amountDuePaise: 21_000 });
      expect(before.body.allowedActions).toContain('collect');

      const c = await as(staffToken, 'post', bk(b.id, '/collect')).send({ method: 'hotel_upi', reference: 'UPI-77' }).expect(200);
      expect(c.body).toMatchObject({ collectedPaise: 21_000, booking: { amountDuePaise: 0 } });
      const pay = await f.prisma.deskPayment.findMany({ where: { bookingId: b.id } });
      expect(pay).toEqual([expect.objectContaining({ method: 'hotel_upi', amountPaise: 21_000, reference: 'UPI-77' })]);
      expect(errMsg(await as(staffToken, 'post', bk(b.id, '/collect')).send({ method: 'cash' }).expect(409))).toMatch(/Nothing is due/);
      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });

      // Hours already collected count: the next desk extension is priced against them.
      const dq = await as(managerToken, 'post', bk(b.id, '/extend/quote')).send({ hours: 1 }).expect(200);
      expect(dq.body).toMatchObject({ amountPaise: 20_000 }); // 5 h = ₹1,000 (cap) − ₹800 already charged
    });
  });

  describe('ledger reconciles (item 3)', () => {
    it('after app bookings, extensions (guest, desk, admin+collect), walk-ins, cancels and refunds', async () => {
      const admin = await f.createUser({ globalRole: GlobalRole.ADMIN });
      const adminToken = await f.tokenFor(admin);
      const wide = await f.seedRoomType(property.id, { type: 'suite', count: 3, hourlyRatePaise: 20_000, fulldayRatePaise: 400_000 });

      // A: paid app stay, checked in at the desk, extended by the guest, the desk and an admin.
      const a = await appBooking(nextHalfHour(60), 3, wide);
      await f.prisma.booking.update({ where: { id: a.id }, data: { checkInAt: new Date() } });
      await as(managerToken, 'post', bk(a.id, '/check-in')).send({ roomNumber: 'S1', guestIdType: 'aadhaar', guestIdLast4: '1111', nationality: 'India', guestCount: 1, idSeen: true }).expect(200);
      const order = await as(a.token, 'post', `/bookings/${a.id}/extend/order`).send({ hours: 2 }).expect(201);
      const sim = await as(a.token, 'post', `/bookings/${a.id}/extend/simulate`).send({ orderId: order.body.orderId }).expect(201);
      await as(a.token, 'post', `/bookings/${a.id}/extend/verify`).send({ orderId: order.body.orderId, paymentId: sim.body.paymentId, signature: sim.body.signature }).expect(201);
      await as(managerToken, 'post', bk(a.id, '/extend')).send({ hours: 1, payment: { method: 'cash' } }).expect(200);
      await as(adminToken, 'post', `/admin/bookings/${a.id}/extend`).send({ hours: 1, reasonText: 'Desk was offline' }).expect(201);
      await as(managerToken, 'post', bk(a.id, '/collect')).send({ method: 'hotel_card' }).expect(200);
      await as(managerToken, 'post', bk(a.id, '/check-out')).send({ early: true }).expect(200);
      // Admin partial refund on the completed stay.
      await as(adminToken, 'post', `/admin/bookings/${a.id}/refund`).send({ amountPaise: 10_000, reasonCategory: 'goodwill' }).expect(201);

      // B: guest cancels early (full refund). C: owner cancels (full refund).
      const bb = await appBooking(nextHalfHour(240), 3, wide);
      await as(bb.token, 'post', `/bookings/${bb.id}/cancel`).send({ reason: 'Plans changed' }).expect(201);
      const cc = await appBooking(nextHalfHour(240), 3, wide);
      await as(ownerToken, 'post', bk(cc.id, '/cancel')).send({ reason: 'Water leak in the room' }).expect(200);

      // Walk-ins: one stays, one is cancelled.
      await as(managerToken, 'post', desk('/walk-ins')).send(walkIn()).expect(201);
      const w2 = await as(managerToken, 'post', desk('/walk-ins')).send(walkIn({ roomNumber: '202' })).expect(201);
      await as(managerToken, 'post', bk(w2.body.id, '/cancel')).send({ reason: 'Guest changed plans' }).expect(200);

      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });
      const bal = await app.get(LedgerService).balances();
      // Money the hotel holds never sits on the platform's books.
      expect(bal.hotel_collected ?? 0).toBe(0);

      // guest_clearing: −(captured online) + (refunds due).
      const captured = await f.prisma.payment.aggregate({ where: { status: 'captured' }, _sum: { amountPaise: true } });
      const apps = await f.prisma.booking.findMany({ where: { source: BookingSource.app } });
      const refunded = apps.reduce((s, x) => s + (x.refundAmountPaise ?? 0), 0);
      expect(bal.guest_clearing).toBe(-(captured._sum.amountPaise ?? 0) + refunded);
      const bRef = apps.find((x) => x.id === bb.id)!;
      const cRef = apps.find((x) => x.id === cc.id)!;
      expect(bRef.refundAmountPaise).toBe(bRef.totalAmountPaise);
      expect(cRef.refundAmountPaise).toBe(cRef.totalAmountPaise);
      expect(refunded).toBe(bRef.totalAmountPaise + cRef.totalAmountPaise + 10_000);

      // owner_payable: owner earnings on online money − the owner share of each refund
      // (walk-in commission is 0 at launch and desk money settles at once).
      // GST rules: a registered hotel is also owed its guests' GST, less TCS
      // and GST on commission (gst-rules.ts).
      const refundLegs = await f.prisma.ledgerEntry.findMany({ where: { memo: 'refund_due', account: 'owner_payable' } });
      const earned = apps
        .filter((x) => x.paymentStatus !== 'pending')
        .reduce((s, x) => s + x.baseAmountPaise - x.platformFeePaise - x.commissionGstPaise + (x.gstLiability === 'hotel' ? x.gstAmountPaise - x.tcsPaise : 0), 0);
      const refundedToOwner = refundLegs.reduce((s, l) => s + (l.direction === 'debit' ? l.amountPaise : -l.amountPaise), 0);
      expect(bal.owner_payable).toBe(earned - refundedToOwner);
      // The refund legs mirror the capture: e.g. B's full refund.
      const bRow = apps.find((x) => x.id === bb.id)!;
      const bLegs = onlineRefundLegs(bRow, bRow.refundAmountPaise ?? 0);
      const bOwner = await f.prisma.ledgerEntry.findFirst({ where: { refId: bb.id, memo: 'refund_due', account: 'owner_payable', direction: 'debit' } });
      expect(bOwner?.amountPaise).toBe(bLegs.find((l) => l.account === 'owner_payable' && l.direction === 'debit')?.amountPaise);
    });
  });

  describe('rules (item 11)', () => {
    it('without a night desk the check-in window stays inside 06:00–22:00', async () => {
      const settings = `/properties/${property.id}/settings`;
      expect(errMsg(await as(ownerToken, 'patch', settings).send({ nightDesk: false, checkinFrom: '05:00' }).expect(400))).toMatch(/between 06:00 and 22:00/);
      await as(ownerToken, 'patch', settings).send({ nightDesk: true, checkinFrom: '00:00', checkinTo: '23:30' }).expect(200);
      // Turning the night desk off with a night window is refused too.
      expect(errMsg(await as(ownerToken, 'patch', settings).send({ nightDesk: false }).expect(400))).toMatch(/night desk/);
      await as(ownerToken, 'patch', settings).send({ nightDesk: false, checkinFrom: '07:00', checkinTo: '21:00' }).expect(200);
    });

    it('room-count guard counts rooms out of order and stays still being cleaned', async () => {
      await f.prisma.roomType.update({ where: { id: room.id }, data: { outOfOrderCount: 1 } });
      await f.seedBooking(property, room, { status: BookingStatus.checked_in, roomNumber: '1' });
      await f.seedBooking(property, room, {
        status: BookingStatus.completed,
        checkInAt: new Date(Date.now() - 3 * 60 * MINUTE_MS),
        checkOutAt: new Date(Date.now() - 10 * MINUTE_MS),
        blockedUntil: new Date(Date.now() + 20 * MINUTE_MS),
      });
      // 3 rooms, 1 out of order: dropping to 2 leaves 1 to sell but 2 are in use.
      const res = await as(ownerToken, 'patch', `/properties/${property.id}/rooms/${room.id}`).send({ count: 2 }).expect(409);
      expect(res.body.error.peak).toBe(2);
    });

    it('out of order checks bookings days ahead; nationality "IN" is Indian; day close only today/yesterday; walk-in commission stays 0', async () => {
      const ahead = new Date(Date.now() + 4 * 24 * 60 * MINUTE_MS);
      await f.seedBooking(property, room, { checkInAt: ahead });
      await f.seedBooking(property, room, { checkInAt: ahead });
      expect(errMsg(await as(managerToken, 'patch', `/owner/properties/${property.id}/rooms/${room.id}/out-of-order`).send({ count: 2, reason: 'AC repair' }).expect(409))).toMatch(/up to 2 are booked/);

      const w = await as(managerToken, 'post', desk('/walk-ins')).send(walkIn({ nationality: 'IN' })).expect(201);
      expect(w.body).toMatchObject({ nationality: 'Indian', formCStatus: 'not_needed' });

      expect(errMsg(await as(managerToken, 'post', desk('/day-close')).send({ date: '2020-01-01' }).expect(400))).toMatch(/only today or yesterday/);

      const sa = await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN });
      const saToken = await f.tokenFor(sa);
      await as(saToken, 'patch', '/super-admin/settings').send({ walkInCommissionPct: 5 }).expect(400);
    });
  });

  describe('analytics (item 13) and legacy availability (L9)', () => {
    it('owner analytics: hours sold vs sellable and lengthMix as an ordered array', async () => {
      await as(managerToken, 'post', desk('/walk-ins')).send(walkIn({ hours: 5 })).expect(201);
      const a = await as(ownerToken, 'get', `/owner/properties/${property.id}/analytics?days=7`).expect(200);
      expect(a.body.totals).toMatchObject({ avgHoursPerStay: 5, avgHours: 5, roomHoursSold: 5, roomHoursSellable: 3 * 7 * 24 });
      expect(a.body.lengthMix.map((m: { bucket: string }) => m.bucket)).toEqual(['<3h', '3–6h', '6–12h', '12–24h', 'multi-day']);
      expect(a.body.lengthMix[1]).toEqual({ bucket: '3–6h', count: 1 });
    });

    it('legacy availability is 404 for a property that is not live and never lists intervals', async () => {
      const date = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
      const ok = await f.http().get(`/properties/${property.id}/availability`).query({ roomTypeId: room.id, date }).expect(200);
      expect(ok.body.hours).toHaveLength(24);
      expect(ok.body.bookedIntervals).toBeUndefined();
      await f.prisma.property.update({ where: { id: property.id }, data: { status: 'pending_review' } });
      await f.http().get(`/properties/${property.id}/availability`).query({ roomTypeId: room.id, date }).expect(404);
    });
  });

  describe('guest ID digits in history (M1)', () => {
    it('new history rows say "ID recorded"; the m11b migration scrubs old rows', async () => {
      const b = await f.seedBooking(property, room);
      await as(managerToken, 'post', bk(b.id, '/check-in')).send({ roomNumber: '7', guestIdType: 'aadhaar', guestIdLast4: '9081', nationality: 'Indian', guestCount: 1, idSeen: true }).expect(200);
      const w = await as(managerToken, 'post', desk('/walk-ins')).send(walkIn({ guestIdLast4: '5566' })).expect(201);
      const rows = await f.prisma.bookingActivity.findMany({ where: { bookingId: { in: [b.id, w.body.id] } } });
      expect(rows.map((r) => r.details).join(' | ')).not.toMatch(/9081|5566/);
      expect(rows.find((r) => r.action === 'checked_in')?.details).toContain('ID recorded: Aadhaar');
      // The decrypting view still shows the masked digits.
      expect((await as(managerToken, 'get', bk(b.id)).expect(200)).body.guestIdMasked).toBe('••9081');

      // Old rows written before the fix are rewritten by the migration's UPDATE.
      const old = await f.prisma.bookingActivity.create({
        data: { bookingId: b.id, propertyId: property.id, actorName: 'Old', action: 'checked_in', details: 'Checked in · room 104 · Driving licence ••3310' },
      });
      const sql = readFileSync(join(__dirname, '../prisma/migrations/20261225010000_m11b_review_fixes/migration.sql'), 'utf8');
      const update = sql.slice(sql.indexOf('UPDATE "bookings"."booking_activity"'));
      await f.prisma.$executeRawUnsafe(update.slice(0, update.indexOf(';') + 1));
      expect((await f.prisma.bookingActivity.findUniqueOrThrow({ where: { id: old.id } })).details).toBe('Checked in · room 104 · ID recorded: Driving licence');
    });
  });

  describe('room-number backstop index (CTO P1 #6)', () => {
    it('refuses a second in-house guest with the same room number (case-insensitive) and maps it to the room clash', async () => {
      await f.seedBooking(property, room, { status: BookingStatus.checked_in, roomNumber: 'A1' });
      const second = await f.seedBooking(property, room);
      const err = await f.prisma.booking
        .update({ where: { id: second.id }, data: { status: BookingStatus.checked_in, roomNumber: 'a1' } })
        .catch((e: unknown) => e);
      expect(isInHouseRoomClash(err)).toBe(true);
      // A completed stay frees the number.
      await f.prisma.booking.updateMany({ where: { roomNumber: 'A1' }, data: { status: BookingStatus.completed } });
      await expect(
        f.prisma.booking.update({ where: { id: second.id }, data: { status: BookingStatus.checked_in, roomNumber: 'a1' } }),
      ).resolves.toBeDefined();
    });
  });
});
