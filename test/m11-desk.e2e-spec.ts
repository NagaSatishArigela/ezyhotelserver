import { INestApplication } from '@nestjs/common';
import {
  BookingSource,
  BookingStatus,
  FormCStatus,
  GlobalRole,
  LedgerAccount,
  Property,
  PropertyRole,
  RoomType,
  User,
} from '@prisma/client';
import { businessDateOf, businessDayBounds } from '../src/modules/desk/desk-rules';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { HOUR_MS, M11Fixtures, MINUTE_MS, errMsg, istAt, istDatePlus } from './utils/m11-fixtures';

/**
 * M11 e2e — the front desk over real HTTP: today board, search, QR scan,
 * check-in rules (room clash, foreign guest + Form C, ID last 4), check-out,
 * no-show / reinstate, cancel and refund, notes, Form C, desk extension with
 * payment, walk-ins (server price, ledger, misuse flag), handover, day close,
 * guest register, payouts excluding walk-ins, and an overall balanced ledger.
 *
 * Default room: ₹200/h, ₹1,000/day; GST 5 % (day price ≤ ₹7,500).
 */
describe('M11 front desk (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

  let owner: User;
  let manager: User;
  let property: Property;
  let room: RoomType;
  let ownerToken: string;
  let managerToken: string;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9500000000);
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
    property = await f.seedProperty(owner);
    await f.addRole(manager, property, PropertyRole.MANAGER);
    room = await f.seedRoomType(property.id, { count: 3 });
    ownerToken = await f.tokenFor(owner);
    managerToken = await f.tokenFor(manager);
  });

  const desk = (p = '') => `/owner/properties/${property.id}/desk${p}`;
  const bk = (id: string, p = '') => `/owner/properties/${property.id}/bookings/${id}${p}`;
  const nowMin = () => new Date(Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS);

  function asManager(method: 'get' | 'post' | 'patch', path: string) {
    return f.http()[method](path).set('Authorization', `Bearer ${managerToken}`);
  }

  const indianGuest = { roomNumber: '101', guestIdType: 'aadhaar', guestIdLast4: '1234', nationality: 'Indian', guestCount: 1, idSeen: true };

  function walkInBody(overrides: Record<string, unknown> = {}) {
    return {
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
      ...overrides,
    };
  }

  // ─── Board, search, scan ───────────────────────────────────────────────

  describe('today, search and scan', () => {
    it('sorts arrivals, in house, overdue and no-shows and counts free rooms', async () => {
      const now = nowMin();
      const dayStart = businessDayBounds(businessDateOf(now)).start;
      await f.seedBooking(property, room, { checkInAt: new Date(now.getTime() + 5 * MINUTE_MS), guestName: 'Arriving Soon' });
      await f.seedBooking(property, room, { checkInAt: new Date(now.getTime() - HOUR_MS), status: BookingStatus.checked_in, roomNumber: '101', qrCode: null, guestName: 'In House' });
      await f.seedBooking(property, room, {
        checkInAt: new Date(now.getTime() - 4 * HOUR_MS),
        checkOutAt: new Date(now.getTime() - 30 * MINUTE_MS),
        status: BookingStatus.checked_in,
        roomNumber: '102',
        qrCode: null,
        guestName: 'Overdue Guest',
      });
      const noShowAt = new Date(Math.max(dayStart.getTime() + MINUTE_MS, now.getTime() - 20 * MINUTE_MS));
      await f.seedBooking(property, room, { checkInAt: noShowAt, status: BookingStatus.no_show, guestName: 'Never Came' });

      const res = await asManager('get', desk('/today')).expect(200);
      const names = (k: string) => res.body[k].map((b: { guestName: string }) => b.guestName);
      expect(names('arrivals')).toEqual(['Arriving Soon']);
      expect(names('inHouse').sort()).toEqual(['In House', 'Overdue Guest']);
      expect(names('overdue')).toEqual(['Overdue Guest']);
      expect(names('noShows')).toEqual(['Never Came']);
      expect(res.body.attention.map((a: { kind: string }) => a.kind)).toContain('overdue');
      expect(res.body.businessDate).toBe(businessDateOf(now));
      // 3 rooms; in house + overdue occupy 2 now (the arrival starts in 5 minutes).
      expect(res.body.freeNow).toEqual([expect.objectContaining({ roomTypeId: room.id, sellable: 3, inUse: 2, free: 1 })]);
      expect(res.body.counts).toMatchObject({ arrivals: 1, inHouse: 2, overdue: 1, noShows: 1 });
    });

    it('finds bookings by the last 4 phone digits, name or booking number (this property only)', async () => {
      const b = await f.seedBooking(property, room, { checkInAt: istAt(istDatePlus(1), 10), guestPhone: '+91 98765 01234', guestName: 'Sita Devi' });
      const otherOwner = await f.createUser();
      const other = await f.seedProperty(otherOwner);
      const otherRoom = await f.seedRoomType(other.id);
      await f.seedBooking(other, otherRoom, { guestPhone: '9000001234', guestName: 'Other Hotel Guest' });

      const byPhone = await asManager('get', desk('/search')).query({ q: '1234' }).expect(200);
      expect(byPhone.body.map((r: { id: string }) => r.id)).toEqual([b.id]);
      const byName = await asManager('get', desk('/search')).query({ q: 'sita' }).expect(200);
      expect(byName.body.map((r: { id: string }) => r.id)).toEqual([b.id]);
      const byRef = await asManager('get', desk('/search')).query({ q: b.bookingRef.slice(-6) }).expect(200);
      expect(byRef.body.map((r: { id: string }) => r.id)).toEqual([b.id]);
      expect(JSON.stringify(byPhone.body)).not.toContain('qrCode');
    });

    it('scan: valid QR, another property, already used, too early, unpaid', async () => {
      const now = nowMin();
      const ok = await f.seedBooking(property, room, { checkInAt: new Date(now.getTime() + 10 * MINUTE_MS) });
      const res = await asManager('post', desk('/scan')).send({ qrCode: ok.qrCode }).expect(200);
      expect(res.body.booking).toMatchObject({ id: ok.id, roomTypeName: 'AC Room', stayLabel: '3 h' });
      expect(res.body.booking.qrCode).toBeUndefined();

      const otherOwner = await f.createUser();
      const other = await f.seedProperty(otherOwner);
      const otherRoom = await f.seedRoomType(other.id);
      const foreign = await f.seedBooking(other, otherRoom);
      expect(errMsg(await asManager('post', desk('/scan')).send({ qrCode: foreign.qrCode }).expect(409))).toMatch(/different property/);

      const early = await f.seedBooking(property, room, { checkInAt: new Date(now.getTime() + 2 * HOUR_MS) });
      expect(errMsg(await asManager('post', desk('/scan')).send({ qrCode: early.qrCode }).expect(409))).toMatch(/Check-in opens at/);

      const unpaid = await f.seedBooking(property, room, { status: BookingStatus.pending_payment, paymentStatus: 'pending' });
      expect(errMsg(await asManager('post', desk('/scan')).send({ qrCode: unpaid.qrCode }).expect(409))).toMatch(/not paid/);

      // Check in with the QR, then the same QR can't be used again.
      await asManager('post', bk(ok.id, '/check-in')).send({ ...indianGuest, qrCode: ok.qrCode }).expect(200);
      expect(errMsg(await asManager('post', desk('/scan')).send({ qrCode: ok.qrCode }).expect(409))).toMatch(/used already/);
    });
  });

  // ─── Check-in / check-out ──────────────────────────────────────────────

  describe('check-in rules', () => {
    it('checks in an Indian guest with the last 4 digits, stores them encrypted and masks them', async () => {
      const b = await f.seedBooking(property, room);
      const res = await asManager('post', bk(b.id, '/check-in')).send(indianGuest).expect(200);
      expect(res.body).toMatchObject({ status: 'checked_in', roomNumber: '101', guestIdType: 'aadhaar', nationality: 'Indian', formCStatus: 'not_needed', guestIdMasked: '••1234' });
      expect(res.body.guestIdLast4Encrypted).toBeUndefined();
      expect(res.body.checkedInByUserId).toBeUndefined(); // staff ids stay server-side (L8)
      const row = await f.prisma.booking.findUniqueOrThrow({ where: { id: b.id } });
      expect(row.checkedInByUserId).toBe(manager.id);
      expect(row.guestIdLast4Encrypted).toBeTruthy();
      expect(row.guestIdLast4Encrypted).not.toContain('1234');
      expect(row.qrCode).toBeNull();

      const detail = await asManager('get', bk(b.id)).expect(200);
      expect(detail.body.guestIdMasked).toBe('••1234');
      expect(detail.body.activity.map((a: { action: string }) => a.action)).toContain('checked_in');
    });

    it('refuses a room number held by an in-house guest, bad last-4 digits, a wrong QR and an early arrival', async () => {
      const first = await f.seedBooking(property, room, { guestName: 'First Guest' });
      await asManager('post', bk(first.id, '/check-in')).send(indianGuest).expect(200);
      const second = await f.seedBooking(property, room);

      expect(errMsg(await asManager('post', bk(second.id, '/check-in')).send(indianGuest).expect(409))).toMatch(/Room 101 is occupied by First Guest/);
      // Case-insensitive, trimmed room numbers clash too.
      await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: ' 101 ' }).expect(409);
      expect(errMsg(await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: '102', guestIdLast4: '12a4' }).expect(400))).toMatch(/last 4 digits/);
      await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: '102', guestIdLast4: '123' }).expect(400);
      await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: '102', guestIdLast4: '123456789' }).expect(400);
      expect(errMsg(await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: '102', idSeen: false }).expect(400))).toMatch(/seen the original ID/);
      expect(errMsg(await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: '102', qrCode: 'not-the-qr' }).expect(409))).toMatch(/does not match/);
      await asManager('post', bk(second.id, '/check-in')).send({ ...indianGuest, roomNumber: '102', guestCount: 9 }).expect(400);

      const early = await f.seedBooking(property, room, { checkInAt: new Date(Date.now() + 2 * HOUR_MS) });
      expect(errMsg(await asManager('post', bk(early.id, '/check-in')).send({ ...indianGuest, roomNumber: '103' }).expect(409))).toMatch(/Check-in opens at/);

      // After the first guest checks out, room 101 is free again.
      await asManager('post', bk(first.id, '/check-out')).send({ early: true }).expect(200);
      await asManager('post', bk(second.id, '/check-in')).send(indianGuest).expect(200);
    });

    it('a foreign guest must show a passport; Form C is pending until the desk files the reference', async () => {
      const b = await f.seedBooking(property, room, { guestName: 'John Smith' });
      const foreign = { ...indianGuest, nationality: 'British', guestIdType: 'aadhaar' };
      expect(errMsg(await asManager('post', bk(b.id, '/check-in')).send(foreign).expect(400))).toMatch(/passport/);
      const res = await asManager('post', bk(b.id, '/check-in')).send({ ...foreign, guestIdType: 'passport', guestIdLast4: '9876' }).expect(200);
      expect(res.body).toMatchObject({ nationality: 'British', formCStatus: 'pending', guestIdMasked: '••9876' });

      const today = await asManager('get', desk('/today')).expect(200);
      expect(today.body.formCDue).toBe(1);
      expect(today.body.attention.map((a: { kind: string }) => a.kind)).toContain('form_c_due');

      await asManager('patch', bk(b.id, '/form-c')).send({ formCRef: '12' }).expect(400);
      const filed = await asManager('patch', bk(b.id, '/form-c')).send({ formCRef: 'frro-2026-778899' }).expect(200);
      expect(filed.body).toMatchObject({ formCStatus: 'filed', formCRef: 'FRRO-2026-778899' });

      const indian = await f.seedBooking(property, room);
      await asManager('post', bk(indian.id, '/check-in')).send({ ...indianGuest, roomNumber: '102' }).expect(200);
      expect(errMsg(await asManager('patch', bk(indian.id, '/form-c')).send({ formCRef: 'FRRO-123456' }).expect(409))).toMatch(/only for foreign guests/);
    });

    it('check-out: 409 early_checkout with time left, then early:true; keeps the cleaning buffer from now', async () => {
      const b = await f.seedBooking(property, room);
      await asManager('post', bk(b.id, '/check-in')).send(indianGuest).expect(200);
      const early = await asManager('post', bk(b.id, '/check-out')).send({}).expect(409);
      expect(early.body.error).toMatchObject({ code: 'early_checkout' });
      expect(errMsg(early)).toMatch(/No refund is given for unused hours/);

      const before = Date.now();
      const done = await asManager('post', bk(b.id, '/check-out')).send({ early: true }).expect(200);
      expect(done.body.status).toBe('completed');
      const blockedUntil = new Date(done.body.blockedUntil).getTime();
      expect(blockedUntil).toBeGreaterThanOrEqual(before + 30 * MINUTE_MS - 1000);
      expect(blockedUntil).toBeLessThanOrEqual(Date.now() + 30 * MINUTE_MS + 1000);
      await asManager('post', bk(b.id, '/check-out')).send({ early: true }).expect(409);
    });
  });

  // ─── No-show, reinstate, cancel, notes ─────────────────────────────────

  describe('no-show, reinstate, cancel and notes', () => {
    it('marks a no-show only after the check-in time, and reinstates when a room is free', async () => {
      const future = await f.seedBooking(property, room, { checkInAt: new Date(Date.now() + HOUR_MS) });
      expect(errMsg(await asManager('post', bk(future.id, '/no-show')).send({}).expect(409))).toMatch(/only after the check-in time/);

      const late = await f.seedBooking(property, room, { checkInAt: new Date(Date.now() - 40 * MINUTE_MS) });
      const ns = await asManager('post', bk(late.id, '/no-show')).send({ reason: 'Did not answer the phone' }).expect(200);
      expect(ns.body.status).toBe('no_show');
      await asManager('post', bk(late.id, '/check-in')).send(indianGuest).expect(409);

      expect(errMsg(await asManager('post', bk(late.id, '/reinstate')).send({ reason: 'ok' }).expect(400))).toMatch(/at least 5 characters/);
      const back = await asManager('post', bk(late.id, '/reinstate')).send({ reason: 'Guest arrived late, stuck in traffic' }).expect(200);
      expect(back.body.status).toBe('confirmed');
      // Reinstated: check-in is allowed past the no-show window.
      await asManager('post', bk(late.id, '/check-in')).send(indianGuest).expect(200);
    });

    it('refuses to reinstate when that would overbook the room type', async () => {
      const single = await f.seedRoomType(property.id, { type: 'suite', count: 1 });
      const late = await f.seedBooking(property, single, { checkInAt: new Date(Date.now() - 40 * MINUTE_MS) });
      await asManager('post', bk(late.id, '/no-show')).send({}).expect(200);
      // The room is sold to a walk-in meanwhile.
      await asManager('post', desk('/walk-ins')).send(walkInBody({ roomTypeId: single.id })).expect(201);
      expect(errMsg(await asManager('post', bk(late.id, '/reinstate')).send({ reason: 'Guest arrived after all' }).expect(409))).toMatch(/Reinstating would overbook/);
    });

    it('owner/manager cancel refunds an app booking in full (even inside the guest no-refund window)', async () => {
      const guest = await f.createUser();
      const b = await f.seedBooking(property, room, { checkInAt: new Date(Date.now() + HOUR_MS), guestId: guest.id });
      await asManager('post', bk(b.id, '/cancel')).send({ reason: 'no' }).expect(400);
      const res = await asManager('post', bk(b.id, '/cancel')).send({ reason: 'Water leak in the room' }).expect(200);
      // Managers don't see money unless the owner allows it (M2); the row has the full refund.
      expect(res.body).toMatchObject({ status: 'cancelled', refundAmountPaise: null, cancelReason: 'Water leak in the room', cancelledBy: 'hotel' });
      const row = await f.prisma.booking.findUniqueOrThrow({ where: { id: b.id } });
      expect(row).toMatchObject({ refundAmountPaise: b.totalAmountPaise, cancelledBy: `staff:${manager.id}` });
      await asManager('post', bk(b.id, '/cancel')).send({ reason: 'Water leak in the room' }).expect(409);
    });

    it('adds notes of the allowed categories and shows them on the booking', async () => {
      const b = await f.seedBooking(property, room);
      const note = await asManager('post', bk(b.id, '/notes')).send({ category: 'complaint', text: 'AC is noisy in 101' }).expect(201);
      expect(note.body).toMatchObject({ category: 'complaint', text: 'AC is noisy in 101', byName: 'Manoj Manager' });
      await asManager('post', bk(b.id, '/notes')).send({ category: 'gossip', text: 'Not a category' }).expect(400);
      await asManager('post', bk(b.id, '/notes')).send({ category: 'other', text: 'hi' }).expect(400);
      const detail = await asManager('get', bk(b.id)).expect(200);
      expect(detail.body.notes).toHaveLength(1);
      expect(detail.body.activity.map((a: { action: string }) => a.action)).toContain('note_added');
    });
  });

  // ─── Extensions at the desk ────────────────────────────────────────────

  describe('desk extension', () => {
    it('prices extra hours (capped), needs a payment method, records the desk payment and a balanced ledger', async () => {
      const b = await f.seedBooking(property, room); // 3 h = ₹600 base
      await asManager('post', bk(b.id, '/check-in')).send(indianGuest).expect(200);

      const q = await asManager('post', bk(b.id, '/extend/quote')).send({ hours: 2 }).expect(200);
      expect(q.body).toMatchObject({ amountPaise: 40_000, gstPaise: 2_000, totalPaise: 42_000, available: true });

      expect(errMsg(await asManager('post', bk(b.id, '/extend')).send({ hours: 2 }).expect(400))).toMatch(/Pick how the guest paid/);
      const res = await asManager('post', bk(b.id, '/extend')).send({ hours: 2, payment: { method: 'hotel_upi', reference: 'UPI-REF-99' } }).expect(200);
      expect(res.body.booking).toMatchObject({ durationHours: 5, stayLabel: '5 h' });
      expect(res.body.deskPayment).toMatchObject({ method: 'hotel_upi', amountPaise: 42_000, reference: 'UPI-REF-99' });
      expect(new Date(res.body.booking.checkOutAt).getTime()).toBe(b.checkOutAt.getTime() + 2 * HOUR_MS);

      // Past the cap: no charge, no payment needed.
      const free = await asManager('post', bk(b.id, '/extend')).send({ hours: 3 }).expect(200);
      expect(free.body.quote.totalPaise).toBe(0);
      expect(free.body.deskPayment).toBeNull();

      const detail = await asManager('get', bk(b.id)).expect(200);
      expect(detail.body.extensions).toHaveLength(2);
      expect(detail.body.deskPayments).toHaveLength(1);

      const legs = await f.prisma.ledgerEntry.findMany({ where: { refId: b.id } });
      expect(legs.find((l) => l.account === LedgerAccount.hotel_collected)).toMatchObject({ direction: 'debit', amountPaise: 42_000 });
      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });
    });

    it('does not charge the guest again in the app for hours already paid at the desk', async () => {
      const guest = await f.createUser();
      const b = await f.seedBooking(property, room, { guestId: guest.id });
      await asManager('post', bk(b.id, '/check-in')).send(indianGuest).expect(200);
      await asManager('post', bk(b.id, '/extend')).send({ hours: 2, payment: { method: 'cash' } }).expect(200); // now 5 h, ₹1,000 paid in total
      const q = await f.http().post(`/bookings/${b.id}/extend/quote`).set('Authorization', `Bearer ${await f.tokenFor(guest)}`).send({ hours: 1 }).expect(201);
      // 6 h costs the full-day ₹1,000, all of it already paid.
      expect(q.body).toMatchObject({ newTotalHours: 6, amountPaise: 0, totalPaise: 0 });
    });

    it('refuses to extend into the next guest and only extends in-house guests', async () => {
      const single = await f.seedRoomType(property.id, { type: 'dorm', count: 1 });
      const b = await f.seedBooking(property, single);
      await asManager('post', bk(b.id, '/check-in')).send(indianGuest).expect(200);
      await f.seedBooking(property, single, { checkInAt: new Date(b.checkOutAt.getTime() + 60 * MINUTE_MS) });
      const q = await asManager('post', bk(b.id, '/extend/quote')).send({ hours: 2 }).expect(200);
      expect(q.body.available).toBe(false);
      expect(q.body.maxHoursAvailable).toBe(0);
      await asManager('post', bk(b.id, '/extend')).send({ hours: 2, payment: { method: 'cash' } }).expect(409);

      const notIn = await f.seedBooking(property, room, { checkInAt: istAt(istDatePlus(1), 10) });
      await asManager('post', bk(notIn.id, '/extend/quote')).send({ hours: 1 }).expect(409);
    });
  });

  // ─── Walk-ins ──────────────────────────────────────────────────────────

  describe('walk-ins', () => {
    it('books and checks in at the server price, records the desk payment and a ledger that balances', async () => {
      const res = await asManager('post', desk('/walk-ins')).send(walkInBody()).expect(201);
      expect(res.body).toMatchObject({
        status: 'checked_in',
        source: 'walk_in',
        roomNumber: '201',
        durationHours: 3,
        // Managers don't see money fields (M2) but do get the walk-in quote they charged.
        baseAmountPaise: null,
        totalAmountPaise: null,
        quote: expect.objectContaining({ basePaise: 60_000, gstPaise: 3_000, totalPaise: 63_000 }),
        paymentMethod: 'cash',
        isFlagged: false,
        guestIdMasked: '••4321',
      });
      expect(res.body.createdByUserId).toBeUndefined();
      const row = await f.prisma.booking.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row).toMatchObject({ guestId: null, baseAmountPaise: 60_000, gstAmountPaise: 3_000, totalAmountPaise: 63_000, platformFeePaise: 0, createdByUserId: manager.id });
      expect(new Date(res.body.checkInAt).getUTCSeconds()).toBe(0);
      expect(res.body.qrCode).toBeUndefined();

      const pay = await f.prisma.deskPayment.findMany({ where: { bookingId: res.body.id } });
      expect(pay).toEqual([expect.objectContaining({ method: 'cash', amountPaise: 63_000, takenByUserId: manager.id })]);
      const legs = await f.prisma.ledgerEntry.findMany({ where: { refId: res.body.id } });
      expect(legs.map((l) => [l.account, l.direction, l.amountPaise]).sort()).toEqual(
        [
          [LedgerAccount.hotel_collected, 'debit', 63_000],
          [LedgerAccount.owner_payable, 'credit', 63_000],
          // Settled at once: the hotel already holds the money (owner_payable not inflated).
          [LedgerAccount.owner_payable, 'debit', 63_000],
          [LedgerAccount.hotel_collected, 'credit', 63_000],
        ].sort(),
      );
      expect(legs.some((l) => l.account === LedgerAccount.guest_clearing)).toBe(false);
      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });
    });

    it('the desk cannot type a price, and gets plain errors for bad input', async () => {
      await asManager('post', desk('/walk-ins')).send(walkInBody({ totalAmountPaise: 1 })).expect(400);
      await asManager('post', desk('/walk-ins')).send(walkInBody({ baseAmountPaise: 1 })).expect(400);
      expect(errMsg(await asManager('post', desk('/walk-ins')).send(walkInBody({ guestPhone: '12345' })).expect(400))).toMatch(/10-digit Indian mobile/);
      expect(errMsg(await asManager('post', desk('/walk-ins')).send(walkInBody({ hours: 2 })).expect(400))).toMatch(/Pick a stay of 3 to 168 hours/);
      await asManager('post', desk('/walk-ins')).send(walkInBody({ payment: { method: 'bitcoin' } })).expect(400);
      const otherOwner = await f.createUser();
      const other = await f.seedProperty(otherOwner);
      const foreignRoom = await f.seedRoomType(other.id);
      await asManager('post', desk('/walk-ins')).send(walkInBody({ roomTypeId: foreignRoom.id })).expect(404);
    });

    it('an overdue in-house guest still holds the room: no walk-in or app sale of it until they check out', async () => {
      const single = await f.seedRoomType(property.id, { type: 'suite', count: 1 });
      const now = nowMin();
      const overdue = await f.seedBooking(property, single, {
        checkInAt: new Date(now.getTime() - 4 * HOUR_MS),
        checkOutAt: new Date(now.getTime() - 45 * MINUTE_MS),
        status: BookingStatus.checked_in,
        roomNumber: '301',
        qrCode: null,
      });
      expect(errMsg(await asManager('post', desk('/walk-ins')).send(walkInBody({ roomTypeId: single.id })).expect(409))).toMatch(/No Suite is free/);
      const free = await asManager('get', desk('/free-rooms')).query({ hours: 3 }).expect(200);
      expect(free.body.find((r: { roomTypeId: string }) => r.roomTypeId === single.id)).toMatchObject({ available: false });
      const today = await asManager('get', desk('/today')).expect(200);
      expect(today.body.freeNow.find((r: { roomTypeId: string }) => r.roomTypeId === single.id)).toMatchObject({ inUse: 1, free: 0 });

      await asManager('post', bk(overdue.id, '/check-out')).send({}).expect(200);
      // Free again once the room is cleaned (30-min buffer from the actual check-out).
      const later = await asManager('get', desk('/free-rooms')).query({ hours: 3, from: new Date(Date.now() + 31 * MINUTE_MS).toISOString() }).expect(200);
      expect(later.body.find((r: { roomTypeId: string }) => r.roomTypeId === single.id)).toMatchObject({ available: true });
    });

    it('refuses a walk-in when no room is free for the stay (same capacity check as the app)', async () => {
      const single = await f.seedRoomType(property.id, { type: 'suite', count: 1 });
      await f.seedBooking(property, single, { checkInAt: new Date(Date.now() + 2 * HOUR_MS) });
      expect(errMsg(await asManager('post', desk('/walk-ins')).send(walkInBody({ roomTypeId: single.id })).expect(409))).toMatch(/No Suite is free/);
      // A 1-hour stay would fit, but the hotel minimum is 3 h.
      await f.prisma.property.update({ where: { id: property.id }, data: { minBookingHours: 1 } });
      await asManager('post', desk('/walk-ins')).send(walkInBody({ roomTypeId: single.id, hours: 1 })).expect(201);
    });

    it('flags a walk-in when the same phone booked this property in the app in the last 24 h', async () => {
      const appGuest = await f.createUser({ phone: '9811122233' });
      const created = await f
        .http()
        .post('/bookings')
        .set('Authorization', `Bearer ${await f.tokenFor(appGuest)}`)
        .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: istAt(istDatePlus(2), 10).toISOString(), durationHours: 3, guestCount: 1 })
        .expect(201);

      const res = await asManager('post', desk('/walk-ins')).send(walkInBody({ guestPhone: '+91 98111 22233' })).expect(201);
      // The misuse flag is for the owner and admins only (L11): the manager never sees it.
      expect(res.body).toMatchObject({ isFlagged: false, flagType: null, flagNotes: null });
      const ownerView = await f.http().get(bk(res.body.id)).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(ownerView.body).toMatchObject({ isFlagged: true, flagType: 'walk_in_after_app_booking' });
      expect(ownerView.body.flagNotes).toContain(created.body.bookingRef);
      const anomalies = await f.prisma.anomaly.findMany({ where: { entityId: res.body.id } });
      expect(anomalies).toHaveLength(1);

      // A different phone is not flagged.
      const clean = await asManager('post', desk('/walk-ins')).send(walkInBody({ guestPhone: '9822233344', roomNumber: '202' })).expect(201);
      expect((await f.prisma.booking.findUniqueOrThrow({ where: { id: clean.body.id } })).isFlagged).toBe(false);

      // Contact phone on the app booking (not the account) also counts.
      const otherGuest = await f.createUser();
      await f
        .http()
        .post('/bookings')
        .set('Authorization', `Bearer ${await f.tokenFor(otherGuest)}`)
        .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: istAt(istDatePlus(3), 10).toISOString(), durationHours: 3, guestCount: 1, guestPhone: '98333 44455' })
        .expect(201);
      const viaContact = await asManager('post', desk('/walk-ins')).send(walkInBody({ guestPhone: '9833344455', roomNumber: '203' })).expect(201);
      expect((await f.prisma.booking.findUniqueOrThrow({ where: { id: viaContact.body.id } })).isFlagged).toBe(true);
    });

    it('cancelling a walk-in reverses its ledger and records the money handed back', async () => {
      const w = await asManager('post', desk('/walk-ins')).send(walkInBody()).expect(201);
      const res = await asManager('post', bk(w.body.id, '/cancel')).send({ reason: 'Guest changed their mind' }).expect(200);
      expect(res.body).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded' });
      expect((await f.prisma.booking.findUniqueOrThrow({ where: { id: w.body.id } })).refundAmountPaise).toBe(63_000);
      const pays = await f.prisma.deskPayment.findMany({ where: { bookingId: w.body.id }, orderBy: { createdAt: 'asc' } });
      expect(pays.map((p) => p.amountPaise)).toEqual([63_000, -63_000]);
      const net = await f.prisma.ledgerEntry.groupBy({ by: ['account', 'direction'], where: { refId: w.body.id }, _sum: { amountPaise: true } });
      const sum = (acc: string, dir: string) => net.find((n) => n.account === acc && n.direction === dir)?._sum.amountPaise ?? 0;
      expect(sum('hotel_collected', 'debit') - sum('hotel_collected', 'credit')).toBe(0);
      expect(sum('owner_payable', 'credit') - sum('owner_payable', 'debit')).toBe(0);
      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });
    });
  });

  // ─── Handover, day close, register, timeline ───────────────────────────

  describe('handover, day close, guest register and timeline', () => {
    it('hands over with server-computed shift totals; only the next person can acknowledge, once', async () => {
      await asManager('post', desk('/walk-ins')).send(walkInBody()).expect(201);
      await asManager('post', desk('/walk-ins')).send(walkInBody({ roomNumber: '202', guestPhone: '9822200011', payment: { method: 'hotel_card', reference: 'SLIP 4471' } })).expect(201);

      const preview = await asManager('get', desk('/handover')).expect(200);
      expect(preview.body.shiftTotals).toMatchObject({ cashPaise: 63_000, cardPaise: 63_000, upiPaise: 0 });
      expect(preview.body.myActions.length).toBeGreaterThanOrEqual(2);

      await asManager('post', desk('/handover')).send({ text: 'ok' }).expect(400);
      const h = await asManager('post', desk('/handover')).send({ text: 'Room 201 asked for late check-out.', cashPaise: 1 }).expect(400);
      expect(h.status).toBe(400); // forbidNonWhitelisted: totals come from the server only
      const created = await asManager('post', desk('/handover')).send({ text: 'Room 201 asked for late check-out.' }).expect(201);
      expect(created.body).toMatchObject({ cashPaise: 63_000, cardPaise: 63_000, upiPaise: 0, fromUserId: manager.id });

      expect(errMsg(await asManager('post', desk(`/handover/${created.body.id}/ack`)).expect(409))).toMatch(/your own handover/);
      const ack = await f.http().post(desk(`/handover/${created.body.id}/ack`)).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(ack.body.acknowledgedByUserId).toBe(owner.id);
      await f.http().post(desk(`/handover/${created.body.id}/ack`)).set('Authorization', `Bearer ${ownerToken}`).expect(409);

      // The next shift starts at the handover: totals reset.
      const next = await asManager('get', desk('/handover')).expect(200);
      expect(next.body.shiftTotals).toMatchObject({ cashPaise: 0, cardPaise: 0 });
      expect(next.body.latest.id).toBe(created.body.id);
    });

    it('previews and closes the business day once (409 on a second close, 400 for a future day)', async () => {
      await asManager('post', desk('/walk-ins')).send(walkInBody()).expect(201);
      const today = businessDateOf(new Date());
      const preview = await asManager('get', desk('/day-close')).expect(200);
      expect(preview.body).toMatchObject({ date: today, closed: false });
      expect(preview.body.totals).toMatchObject({ walkIns: 1, deskCashPaise: 63_000, appRevenuePaise: null });
      expect(preview.body.openItems.inHouse).toBe(1);

      const ownerPreview = await f.http().get(desk('/day-close')).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(ownerPreview.body.totals.appRevenuePaise).toEqual(expect.any(Number));

      await asManager('post', desk('/day-close')).send({ date: today }).expect(201);
      expect(errMsg(await asManager('post', desk('/day-close')).send({ date: today }).expect(409))).toMatch(/already closed/);
      const after = await asManager('get', desk('/day-close')).expect(200);
      expect(after.body).toMatchObject({ closed: true, closedBy: 'Manoj Manager' });
      await asManager('post', desk('/day-close')).send({ date: istDatePlus(3) }).expect(400);
    });

    it('guest register lists check-ins with masked IDs and Form C status, never the raw digits', async () => {
      const app1 = await f.seedBooking(property, room, { guestName: 'Asha Rao' });
      await asManager('post', bk(app1.id, '/check-in')).send(indianGuest).expect(200);
      await asManager('post', desk('/walk-ins')).send(walkInBody({ nationality: 'French', guestIdType: 'passport', guestIdLast4: '5566' })).expect(201);

      const today = businessDateOf(new Date());
      const from = istDatePlus(-1) < today ? istDatePlus(-1) : today;
      const res = await asManager('get', desk('/guest-register')).query({ from, to: istDatePlus(0) }).expect(200);
      const rows: Array<Record<string, unknown>> = Array.isArray(res.body) ? res.body : res.body.rows;
      expect(rows).toHaveLength(2);
      const byRoom = Object.fromEntries(rows.map((r) => [r.roomNumber as string, r]));
      expect(byRoom['101']).toMatchObject({ guestName: 'Asha Rao', guestIdMasked: '••1234', nationality: 'Indian', formCStatus: 'not_needed', source: 'app' });
      expect(byRoom['201']).toMatchObject({ guestIdMasked: '••5566', nationality: 'French', formCStatus: 'pending', source: 'walk_in' });
      expect(JSON.stringify(res.body)).not.toMatch(/guestIdLast4|"(5566|1234)"/);
      await asManager('get', desk('/guest-register')).query({ from: istDatePlus(-40), to: istDatePlus(0) }).expect(400);
    });

    it('timeline shows each room type with hourly free counts and its bookings for the business day', async () => {
      await asManager('post', desk('/walk-ins')).send(walkInBody()).expect(201);
      const res = await asManager('get', desk('/timeline')).expect(200);
      expect(res.body.date).toBe(businessDateOf(new Date()));
      const rt = res.body.roomTypes.find((r: { roomTypeId: string }) => r.roomTypeId === room.id);
      expect(rt).toMatchObject({ count: 3, outOfOrder: 0, paused: false });
      expect(rt.hours).toHaveLength(24);
      expect(rt.bookings).toHaveLength(1);
      expect(rt.bookings[0]).toEqual(expect.objectContaining({ roomNumber: '201', status: 'checked_in', blockedUntil: expect.any(String) }));
      const free = await asManager('get', desk('/free-rooms')).query({ hours: 3 }).expect(200);
      expect(free.body[0]).toMatchObject({ roomTypeId: room.id, sellable: 3, free: 2, available: true });
      expect(free.body[0].quote).toMatchObject({ totalPaise: 63_000 });
    });
  });

  // ─── Money: payouts exclude walk-ins; ledger balances ─────────────────

  describe('payouts and ledger', () => {
    it('a payout batch includes completed app bookings and never walk-ins; the whole ledger balances', async () => {
      const admin = await f.createUser({ globalRole: GlobalRole.ADMIN });
      const adminToken = await f.tokenFor(admin);
      const guest = await f.createUser();
      const guestToken = await f.tokenFor(guest);

      // App booking paid through the gateway, checked in and out at the desk.
      const created = await f
        .http()
        .post('/bookings')
        .set('Authorization', `Bearer ${guestToken}`)
        .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: istAt(istDatePlus(1), 10).toISOString(), durationHours: 3, guestCount: 1 })
        .expect(201);
      await f.payAndConfirm(created.body.id, guestToken);
      const start = nowMin();
      await f.prisma.booking.update({
        where: { id: created.body.id },
        data: { checkInAt: start, checkOutAt: new Date(start.getTime() + 3 * HOUR_MS), blockedUntil: new Date(start.getTime() + 3.5 * HOUR_MS) },
      });
      await asManager('post', bk(created.body.id, '/check-in')).send(indianGuest).expect(200);
      await asManager('post', bk(created.body.id, '/check-out')).send({ early: true }).expect(200);

      // Walk-in, extended at the desk, checked out.
      const w = await asManager('post', desk('/walk-ins')).send(walkInBody()).expect(201);
      await asManager('post', bk(w.body.id, '/extend')).send({ hours: 1, payment: { method: 'cash' } }).expect(200);
      await asManager('post', bk(w.body.id, '/check-out')).send({ early: true }).expect(200);
      const walkIn = await f.prisma.booking.findUniqueOrThrow({ where: { id: w.body.id } });
      expect(walkIn.status).toBe(BookingStatus.completed);
      expect(walkIn.source).toBe(BookingSource.walk_in);

      const app = await f.prisma.booking.findUniqueOrThrow({ where: { id: created.body.id } });
      const batch = await f
        .http()
        .post('/admin/payouts/generate')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ cycleStartAt: new Date(Date.now() - 2 * 24 * HOUR_MS).toISOString(), cycleEndAt: new Date(Date.now() + 2 * 24 * HOUR_MS).toISOString() })
        .expect(201);
      expect(batch.body.itemCount).toBe(1);
      // Same cycle again: a clean 409, not a 500.
      await f
        .http()
        .post('/admin/payouts/generate')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ cycleStartAt: new Date(Date.now() - 2 * 24 * HOUR_MS).toISOString(), cycleEndAt: new Date(Date.now() + 2 * 24 * HOUR_MS).toISOString() })
        .expect(409);
      const links = await f.prisma.payoutBookingLink.findMany({});
      expect(links.map((l) => l.bookingId)).toEqual([app.id]);
      expect(links[0].ownerGrossPaise).toBe(app.baseAmountPaise - app.platformFeePaise);

      // Owner sees the payout; the manager may not.
      const ownerPayouts = await f.http().get('/owner/payouts').set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(ownerPayouts.body.items).toHaveLength(1);
      await f.http().get('/owner/payouts').set('Authorization', `Bearer ${managerToken}`).expect(403);

      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });
      const formC = await f.prisma.booking.count({ where: { formCStatus: FormCStatus.pending } });
      expect(formC).toBe(0);
    });
  });
});
