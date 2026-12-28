import { INestApplication } from '@nestjs/common';
import { BookingStatus, ExtensionActor, GlobalRole, Property, RoomType, User } from '@prisma/client';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures, errMsg, istAt, istDatePlus } from './utils/m11-fixtures';

/**
 * M11 e2e — capped per-hour pricing, public quote and availability, app
 * bookings (cap, GST, check-in window, cleaning buffer, peak capacity, the
 * last-room race), guest extensions, room-count guard, out-of-order/pause and
 * the new owner + super-admin settings. Real HTTP against Postgres + Redis.
 *
 * Default room: ₹200/h, ₹1,000/day → the cap is reached at 5 h.
 */
describe('M11 pricing, availability and app bookings (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9300000000);
  });

  afterAll(async () => {
    await f?.resetPlatformSettings();
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(f.prisma);
    await f.resetPlatformSettings();
    f.resetCounters();
  });

  async function world(propOverrides: Partial<Property> = {}, roomOverrides: Partial<RoomType> = {}) {
    const owner = await f.createUser();
    const guest = await f.createUser();
    const property = await f.seedProperty(owner, propOverrides);
    const room = await f.seedRoomType(property.id, roomOverrides);
    return { owner, guest, property, room, ownerToken: await f.tokenFor(owner), guestToken: await f.tokenFor(guest) };
  }

  function book(token: string, property: Property, room: RoomType, checkInAt: Date, durationHours: number, extra: Record<string, unknown> = {}) {
    return f
      .http()
      .post('/bookings')
      .set('Authorization', `Bearer ${token}`)
      .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: checkInAt.toISOString(), durationHours, guestCount: 1, ...extra });
  }

  // ─── Pricing preview ───────────────────────────────────────────────────

  describe('POST /pricing/preview', () => {
    it('requires a signed-in user', async () => {
      await f.http().post('/pricing/preview').send({ hours: [3] }).expect(401);
    });

    it('previews 3 h, the cap point, a capped stay and 26 h = 1 day + 2 h', async () => {
      // A hotel owner (commission is shown only to owners and EzyHotels admins).
      const { ownerToken } = await world();
      const res = await f
        .http()
        .post('/pricing/preview')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ hourlyRatePaise: 20_000, fulldayRatePaise: 100_000, hours: [3, 5, 6, 24, 26], minBookingHours: 3 })
        .expect(200);

      expect(res.body.errors).toEqual([]);
      expect(res.body.capFromHours).toBe(5);
      const byHours = Object.fromEntries(res.body.quotes.map((q: { hours: number }) => [q.hours, q]));
      expect(byHours[3]).toMatchObject({ basePaise: 60_000, capApplied: false, gstRatePct: 5, gstPaise: 3_000, totalPaise: 63_000, commissionPaise: 9_000, ownerEarningsPaise: 51_000 });
      expect(byHours[5]).toMatchObject({ basePaise: 100_000, capApplied: false });
      expect(byHours[6]).toMatchObject({ basePaise: 100_000, capApplied: true, label: 'hourly' });
      expect(byHours[24]).toMatchObject({ basePaise: 100_000, fullDays: 1, extraHours: 0, label: 'fullday' });
      expect(byHours[26]).toMatchObject({ basePaise: 140_000, fullDays: 1, extraHours: 2, capApplied: false });
      expect(byHours[3].snapshot).toBeUndefined();
    });

    it('reports the rate rules (₹100–₹5,000 hourly, day ≥ 4× hourly) and lengths under the minimum', async () => {
      const owner = await f.createUser();
      const token = await f.tokenFor(owner);
      const low = await f.http().post('/pricing/preview').set('Authorization', `Bearer ${token}`)
        .send({ hourlyRatePaise: 5_000, fulldayRatePaise: 100_000, hours: [3] }).expect(200);
      expect(low.body.errors.join(' ')).toMatch(/between ₹100 and ₹5,000/);

      const ratio = await f.http().post('/pricing/preview').set('Authorization', `Bearer ${token}`)
        .send({ hourlyRatePaise: 20_000, fulldayRatePaise: 60_000, hours: [3] }).expect(200);
      expect(ratio.body.errors.join(' ')).toMatch(/at least 4× the hourly rate/);

      const short = await f.http().post('/pricing/preview').set('Authorization', `Bearer ${token}`)
        .send({ hourlyRatePaise: 20_000, fulldayRatePaise: 100_000, hours: [2, 3], minBookingHours: 3 }).expect(200);
      expect(short.body.errors.join(' ')).toMatch(/shorter than the minimum stay of 3 h/);
      expect(short.body.quotes.map((q: { hours: number }) => q.hours)).toEqual([3]);

      await f.http().post('/pricing/preview').set('Authorization', `Bearer ${token}`)
        .send({ hourlyRatePaise: 20_000, hours: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }).expect(400);
    });
  });

  // ─── Public quote ──────────────────────────────────────────────────────

  describe('POST /public/properties/:id/quote', () => {
    it('prices 3 h, caps at the full day, 26 h as 1 day + 2 h, allows 7 days and refuses longer or shorter', async () => {
      const { property, room } = await world();
      const quote = (hours: number) => f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours });

      const three = await quote(3).expect(200);
      expect(three.body).toMatchObject({ hours: 3, basePaise: 60_000, gstPaise: 3_000, totalPaise: 63_000, minHours: 3, maxHours: 168, capFromHours: 5 });
      expect(three.body.snapshot).toBeUndefined();

      expect((await quote(5).expect(200)).body).toMatchObject({ basePaise: 100_000, capApplied: false });
      expect((await quote(12).expect(200)).body).toMatchObject({ basePaise: 100_000, capApplied: true, label: 'hourly' });
      expect((await quote(26).expect(200)).body).toMatchObject({ basePaise: 140_000, fullDays: 1, extraHours: 2, label: 'fullday' });
      expect((await quote(47).expect(200)).body).toMatchObject({ basePaise: 200_000, fullDays: 1, extraHours: 23, capApplied: true });
      expect((await quote(168).expect(200)).body).toMatchObject({ fullDays: 7, extraHours: 0, basePaise: 700_000 });

      expect(errMsg(await quote(169).expect(400))).toMatch(/Longest stay is 168 hours/);
      expect(errMsg(await quote(2).expect(400))).toMatch(/Minimum stay is 3 hours/);
    });

    it('honours the hotel minimum of 1 h, the hourly-only policy and an unknown room type', async () => {
      const { property, room } = await world({ minBookingHours: 1, bookingPolicy: 'hourly' });
      await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours: 1 }).expect(200);
      const tooLong = await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours: 24 }).expect(400);
      expect(errMsg(tooLong)).toMatch(/shorter than 24 hours/);
      await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: '00000000-0000-4000-8000-000000000000', hours: 3 }).expect(404);
    });

    it('limits a room with no day price to 12 h (no cap possible)', async () => {
      const { property, room } = await world({}, { fulldayRatePaise: null });
      await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours: 12 }).expect(200);
      await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours: 13 }).expect(400);
    });
  });

  // ─── Public availability ───────────────────────────────────────────────

  describe('GET /public/properties/:id/availability', () => {
    it('lists IST start times on :00/:30 inside the check-in window with the longest stay that fits', async () => {
      const { property, room, guest } = await world({ nightDesk: false, checkinFrom: '06:00', checkinTo: '22:00' });
      const date = istDatePlus(1);
      // Tomorrow 12:00–14:00 IST is taken (blocked until 14:30 with the 30-min buffer).
      await f.seedBooking(property, room, { checkInAt: istAt(date, 12), hours: 2, guestId: guest.id });

      const res = await f.http().get(`/public/properties/${property.id}/availability`).query({ roomTypeId: room.id, date }).expect(200);
      expect(res.body).toMatchObject({ date, roomTypeId: room.id, minHours: 3, maxHours: 168 });
      const slots: Array<{ startAt: string; label: string; maxHours: number; fromPricePaise: number }> = res.body.slots;
      expect(slots[0]).toMatchObject({ startAt: istAt(date, 6).toISOString(), label: '6:00 AM', fromPricePaise: 60_000 });
      expect(slots[slots.length - 1].label).toBe('10:00 PM');
      for (const s of slots) {
        expect(new Date(s.startAt).getUTCMinutes() % 30).toBe(0);
      }
      const at = (h: number, m = 0) => slots.find((s) => s.startAt === istAt(date, h, m).toISOString());
      // 8:00 + 3 h + 30 min buffer = 11:30 ≤ 12:00; 4 h would end 12:30.
      expect(at(8)?.maxHours).toBe(3);
      // 10:00 fits only 1 h before 12:00 — under the 3 h minimum, so no slot.
      expect(at(10)).toBeUndefined();
      expect(at(13)).toBeUndefined();
      expect(at(14)).toBeUndefined();
      // Free again at 14:30 for the longest stay (7 days).
      expect(at(14, 30)?.maxHours).toBe(168);
    });

    it('offers every half hour with night desk on and rejects a bad date', async () => {
      const { property, room } = await world({ nightDesk: true });
      const date = istDatePlus(2);
      const res = await f.http().get(`/public/properties/${property.id}/availability`).query({ roomTypeId: room.id, date }).expect(200);
      expect(res.body.slots).toHaveLength(48);
      expect(res.body.slots[0].label).toBe('12:00 AM');
      await f.http().get(`/public/properties/${property.id}/availability`).query({ roomTypeId: room.id, date: '25-12-2026' }).expect(400);
    });
  });

  // ─── App booking ───────────────────────────────────────────────────────

  describe('POST /bookings (M11)', () => {
    it('charges the capped price with GST from the slab and saves the rate and snapshot', async () => {
      const { property, room, guestToken } = await world();
      const date = istDatePlus(1);
      const res = await book(guestToken, property, room, istAt(date, 10), 8).expect(201);
      expect(res.body).toMatchObject({
        durationHours: 8,
        bookingType: 'hourly',
        baseAmountPaise: 100_000,
        gstAmountPaise: 5_000,
        totalAmountPaise: 105_000,
        fullDays: 0,
        extraHours: 8,
        status: 'pending_payment',
      });
      expect(Number(res.body.gstRatePct)).toBe(5);
      // The commission (platformFeePaise, pricingSnapshot) stays server-side (L8).
      expect(res.body.platformFeePaise).toBeUndefined();
      expect(res.body.pricingSnapshot).toBeUndefined();
      const saved = await f.prisma.booking.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(saved.platformFeePaise).toBe(15_000);
      expect(saved.pricingSnapshot).toMatchObject({ capApplied: true, gstBasis: 'charged_amount', commissionPct: 15 });
      expect(new Date(res.body.checkOutAt).getTime()).toBe(istAt(date, 18).getTime());
      expect(new Date(res.body.blockedUntil).getTime()).toBe(istAt(date, 18, 30).getTime());

      const multi = await book(guestToken, property, room, istAt(istDatePlus(3), 10), 26).expect(201);
      expect(multi.body).toMatchObject({ bookingType: 'fullday', fullDays: 1, extraHours: 2, baseAmountPaise: 140_000 });

      // Legacy client: fullday with no hours books 24 h.
      const legacy = await book(guestToken, property, room, istAt(istDatePlus(6), 10), undefined as unknown as number, { bookingType: 'fullday' }).expect(201);
      expect(legacy.body).toMatchObject({ durationHours: 24, baseAmountPaise: 100_000 });

      await book(guestToken, property, room, istAt(istDatePlus(9), 10), 169).expect(400);
      await book(guestToken, property, room, istAt(istDatePlus(9), 10), 2).expect(400);
    });

    it('uses the configurable GST slab (super-admin settings) and saves the rate per booking', async () => {
      const { property, guestToken } = await world();
      const premium = await f.seedRoomType(property.id, { type: 'suite', hourlyRatePaise: 100_000, fulldayRatePaise: 900_000 });
      const admin = await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN });
      const adminToken = await f.tokenFor(admin);

      // Government rule (default): the value charged. ₹3,000 for 3 h ≤ ₹7,500 → 5%.
      const charged = await book(guestToken, property, premium, istAt(istDatePlus(3), 10), 3).expect(201);
      expect(Number(charged.body.gstRatePct)).toBe(5);

      // The super admin can still test the room's day price if the CA says so.
      await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${adminToken}`).send({ gstHourlyBasis: 'room_day_price' }).expect(200);
      const high = await book(guestToken, property, premium, istAt(istDatePlus(1), 10), 3).expect(201);
      expect(Number(high.body.gstRatePct)).toBe(18); // day price ₹9,000 > ₹7,500
      expect(high.body.gstAmountPaise).toBe(54_000);

      await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${adminToken}`).send({ gstHighPct: 12 }).expect(200);
      const twelve = await book(guestToken, property, premium, istAt(istDatePlus(2), 10), 3).expect(201);
      expect(Number(twelve.body.gstRatePct)).toBe(12);
      expect(twelve.body.gstAmountPaise).toBe(36_000);

      // Earlier bookings keep the rate they were sold at.
      const first = await f.prisma.booking.findUniqueOrThrow({ where: { id: high.body.id } });
      expect(Number(first.gstRatePct)).toBe(18);
    });

    it('only accepts :00/:30 check-ins inside the IST window unless the night desk is on', async () => {
      const { property, room, guestToken } = await world({ nightDesk: false, checkinFrom: '06:00', checkinTo: '22:00' });
      const date = istDatePlus(1);
      expect(errMsg(await book(guestToken, property, room, istAt(date, 23), 3).expect(400))).toMatch(/between 06:00 and 22:00/);
      expect(errMsg(await book(guestToken, property, room, istAt(date, 5, 30), 3).expect(400))).toMatch(/between 06:00 and 22:00/);
      expect(errMsg(await book(guestToken, property, room, istAt(date, 10, 15), 3).expect(400))).toMatch(/hour or half hour/);
      await book(guestToken, property, room, istAt(date, 22), 3).expect(201);
      await book(guestToken, property, room, istAt(istDatePlus(2), 6, 30), 3).expect(201);

      await f.prisma.property.update({ where: { id: property.id }, data: { nightDesk: true } });
      await book(guestToken, property, room, istAt(istDatePlus(3), 2), 3).expect(201);
    });

    it('blocks the next start until check-out + cleaning buffer', async () => {
      const { property, room, guestToken } = await world();
      const date = istDatePlus(1);
      await book(guestToken, property, room, istAt(date, 10), 3).expect(201);
      expect(errMsg(await book(guestToken, property, room, istAt(date, 13), 3).expect(409))).toMatch(/No rooms of this type are free at that time/);
      const next = await book(guestToken, property, room, istAt(date, 13, 30), 3).expect(201);
      expect(new Date(next.body.blockedUntil).getTime()).toBe(istAt(date, 17).getTime());
      // A 15-min buffer set by the owner applies to new bookings.
      await f.http().patch(`/properties/${property.id}/settings`).set('Authorization', `Bearer ${await f.tokenFor(await f.prisma.user.findUniqueOrThrow({ where: { id: property.ownerId } }))}`)
        .send({ cleaningBufferMinutes: 15 }).expect(200);
      const third = await book(guestToken, property, room, istAt(date, 17), 3).expect(201);
      expect(new Date(third.body.blockedUntil).getTime()).toBe(istAt(date, 20, 15).getTime());
    });

    it('accepts 9–17 with 2 rooms when 8–10, 12–14 and 16–18 are booked (peak, not overlap count)', async () => {
      const { property, guestToken } = await world({ minBookingHours: 2 });
      const room = await f.seedRoomType(property.id, { type: 'nonac', count: 2 });
      const date = istDatePlus(1);
      await book(guestToken, property, room, istAt(date, 8), 2).expect(201);
      await book(guestToken, property, room, istAt(date, 12), 2).expect(201);
      await book(guestToken, property, room, istAt(date, 16), 2).expect(201);
      await book(guestToken, property, room, istAt(date, 9), 8).expect(201);
      // Now both rooms are in use at 9:00 and 16:00.
      await book(guestToken, property, room, istAt(date, 9), 8).expect(409);
      await book(guestToken, property, room, istAt(date, 12), 2).expect(409);
      // 10:30–12:00 has one room left only between bookings: a 1.5 h gap is under the minimum.
      await book(guestToken, property, room, istAt(date, 18, 30), 3).expect(201);
    });

    it('lets exactly one of N parallel guests take the last room (others 409, never 500)', async () => {
      const { property, room } = await world();
      const checkInAt = istAt(istDatePlus(1), 15);
      const guests: User[] = [];
      for (let i = 0; i < 20; i += 1) guests.push(await f.createUser());
      const tokens = await Promise.all(guests.map((g) => f.tokenFor(g)));
      const http = await f.listeningHttp();
      const results = await Promise.all(
        tokens.map((t) =>
          http
            .post('/bookings')
            .set('Authorization', `Bearer ${t}`)
            .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: checkInAt.toISOString(), durationHours: 3, guestCount: 1 }),
        ),
      );
      const codes = results.map((r) => r.status).sort();
      expect(codes.filter((c) => c === 201)).toHaveLength(1);
      expect(codes.filter((c) => c === 409)).toHaveLength(19);
      for (const r of results.filter((x) => x.status === 409)) expect(errMsg(r)).toMatch(/No rooms of this type are free at that time/);
      const active = await f.prisma.booking.count({ where: { roomTypeId: room.id, status: BookingStatus.pending_payment } });
      expect(active).toBe(1);
    });
  });

  // ─── Guest extension ───────────────────────────────────────────────────

  describe('guest extension: quote → order → simulate → verify', () => {
    it('charges price(new total) − paid, moves check-out and buffer, records it and posts a balanced ledger', async () => {
      const { property, room, guestToken } = await world();
      const date = istDatePlus(1);
      const created = await book(guestToken, property, room, istAt(date, 10), 3).expect(201);
      await f.payAndConfirm(created.body.id, guestToken);

      const quote = await f.http().post(`/bookings/${created.body.id}/extend/quote`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 2 }).expect(201);
      expect(quote.body).toMatchObject({ hoursAdded: 2, newTotalHours: 5, amountPaise: 40_000, gstPaise: 2_000, totalPaise: 42_000, available: true });

      const order = await f.http().post(`/bookings/${created.body.id}/extend/order`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 2 }).expect(201);
      expect(order.body).toMatchObject({ requiresPayment: true, amountPaise: 42_000 });
      const sim = await f.http().post(`/bookings/${created.body.id}/extend/simulate`).set('Authorization', `Bearer ${guestToken}`).send({ orderId: order.body.orderId }).expect(201);

      // A forged signature is refused and changes nothing.
      const forged = await f.http().post(`/bookings/${created.body.id}/extend/verify`).set('Authorization', `Bearer ${guestToken}`)
        .send({ orderId: order.body.orderId, paymentId: sim.body.paymentId, signature: 'f'.repeat(64) });
      expect(forged.status).toBe(400);

      // The forged attempt fails the order: start a new one.
      const order2 = await f.http().post(`/bookings/${created.body.id}/extend/order`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 2 }).expect(201);
      const sim2 = await f.http().post(`/bookings/${created.body.id}/extend/simulate`).set('Authorization', `Bearer ${guestToken}`).send({ orderId: order2.body.orderId }).expect(201);
      const verified = await f.http().post(`/bookings/${created.body.id}/extend/verify`).set('Authorization', `Bearer ${guestToken}`)
        .send({ orderId: order2.body.orderId, paymentId: sim2.body.paymentId, signature: sim2.body.signature }).expect(201);
      expect(verified.body).toMatchObject({ durationHours: 5, baseAmountPaise: 100_000, totalAmountPaise: 63_000 + 42_000 });
      expect(new Date(verified.body.checkOutAt).getTime()).toBe(istAt(date, 15).getTime());
      expect(new Date(verified.body.blockedUntil).getTime()).toBe(istAt(date, 15, 30).getTime());

      // Replay of the same verify is refused.
      await f.http().post(`/bookings/${created.body.id}/extend/verify`).set('Authorization', `Bearer ${guestToken}`)
        .send({ orderId: order2.body.orderId, paymentId: sim2.body.paymentId, signature: sim2.body.signature }).expect(409);

      const ext = await f.prisma.bookingExtension.findMany({ where: { bookingId: created.body.id } });
      expect(ext).toHaveLength(1);
      expect(ext[0]).toMatchObject({ hoursAdded: 2, amountPaise: 40_000, gstPaise: 2_000, actor: ExtensionActor.guest });

      // Over the cap: 3 more hours cost nothing and apply at once.
      const free = await f.http().post(`/bookings/${created.body.id}/extend/order`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 3 }).expect(201);
      expect(free.body).toMatchObject({ requiresPayment: false, applied: true });
      expect(free.body.booking.durationHours).toBe(8);

      expect(await f.ledgerImbalance()).toEqual({ overall: 0, unbalancedTxns: [] });
    });

    it('reports the room as taken when the next guest follows, refuses the order, and blocks other guests', async () => {
      const { property, room, guestToken, guest } = await world();
      const other = await f.createUser();
      const date = istDatePlus(1);
      const created = await book(guestToken, property, room, istAt(date, 10), 3).expect(201);
      await f.payAndConfirm(created.body.id, guestToken);
      await book(await f.tokenFor(other), property, room, istAt(date, 14), 3).expect(201);

      const q = await f.http().post(`/bookings/${created.body.id}/extend/quote`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 1 }).expect(201);
      expect(q.body.available).toBe(false);
      await f.http().post(`/bookings/${created.body.id}/extend/order`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 1 }).expect(409);
      // Not your booking → 404.
      await f.http().post(`/bookings/${created.body.id}/extend/quote`).set('Authorization', `Bearer ${await f.tokenFor(other)}`).send({ hours: 1 }).expect(404);
      // 7-day maximum for the whole stay.
      await f.http().post(`/bookings/${created.body.id}/extend/quote`).set('Authorization', `Bearer ${guestToken}`).send({ hours: 166 }).expect(400);
      expect(guest.id).toBeDefined();
    });
  });

  // ─── Rooms: count guard, out of order, pause ───────────────────────────

  describe('room count guard, out-of-order and pause', () => {
    it('refuses to lower the room count below the peak of future bookings and lists the clashes', async () => {
      const { property, ownerToken, guestToken } = await world();
      const room = await f.seedRoomType(property.id, { type: 'nonac', count: 2 });
      const date = istDatePlus(1);
      await book(guestToken, property, room, istAt(date, 10), 4).expect(201);
      await book(guestToken, property, room, istAt(date, 12), 4).expect(201);

      const res = await f.http().patch(`/properties/${property.id}/rooms/${room.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ count: 1 }).expect(409);
      expect(res.body.error.peak).toBe(2);
      expect(res.body.error.clashes).toHaveLength(2);
      expect(res.body.error.clashes[0]).toEqual(expect.objectContaining({ bookingRef: expect.any(String), checkInAt: expect.any(String), checkOutAt: expect.any(String) }));

      await f.http().patch(`/properties/${property.id}/rooms/${room.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ count: 3 }).expect(200);
      // Rate rules on save (rupees here).
      const bad = await f.http().patch(`/properties/${property.id}/rooms/${room.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ hourlyRate: 300, fulldayRate: 900 }).expect(400);
      expect(errMsg(bad)).toMatch(/4× the hourly rate/);
      await f.http().patch(`/properties/${property.id}/rooms/${room.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ hourlyRate: 6000 }).expect(400);
      await f.http().patch(`/properties/${property.id}/rooms/${room.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ hourlyRate: 250, fulldayRate: 1000 }).expect(200);
    });

    it('out-of-order rooms reduce what the app can sell', async () => {
      const { property, ownerToken, guestToken } = await world();
      const room = await f.seedRoomType(property.id, { type: 'nonac', count: 2 });
      const date = istDatePlus(1);
      const ooo = await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/out-of-order`).set('Authorization', `Bearer ${ownerToken}`)
        .send({ count: 1, reason: 'AC repair' }).expect(200);
      expect(ooo.body).toMatchObject({ outOfOrderCount: 1, sellable: 1 });

      await book(guestToken, property, room, istAt(date, 10), 3).expect(201);
      await book(guestToken, property, room, istAt(date, 10), 3).expect(409);

      await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/out-of-order`).set('Authorization', `Bearer ${ownerToken}`).send({ count: 1 }).expect(400);
      await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/out-of-order`).set('Authorization', `Bearer ${ownerToken}`).send({ count: 3, reason: 'Flooded floor' }).expect(400);
      await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/out-of-order`).set('Authorization', `Bearer ${ownerToken}`).send({ count: 0 }).expect(200);
      await book(guestToken, property, room, istAt(date, 10), 3).expect(201);
    });

    it('a paused room type sells nothing; pause is refused while guests are booked', async () => {
      const { property, room, ownerToken, guestToken } = await world();
      const date = istDatePlus(1);
      await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/pause`).set('Authorization', `Bearer ${ownerToken}`).send({ paused: true }).expect(200);
      expect(errMsg(await book(guestToken, property, room, istAt(date, 10), 3).expect(409))).toMatch(/No rooms of this type/);
      const avail = await f.http().get(`/public/properties/${property.id}/availability`).query({ roomTypeId: room.id, date }).expect(200);
      expect(avail.body.slots).toEqual([]);

      await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/pause`).set('Authorization', `Bearer ${ownerToken}`).send({ paused: false }).expect(200);
      await book(guestToken, property, room, istAt(date, 10), 3).expect(201);
      const blocked = await f.http().patch(`/owner/properties/${property.id}/rooms/${room.id}/pause`).set('Authorization', `Bearer ${ownerToken}`).send({ paused: true }).expect(409);
      expect(errMsg(blocked)).toMatch(/booked or in house/);
    });
  });

  // ─── Settings ──────────────────────────────────────────────────────────

  describe('owner settings (new M11 fields)', () => {
    it('reads and saves the new fields and validates their ranges', async () => {
      const { property, ownerToken } = await world();
      const get = await f.http().get(`/properties/${property.id}/settings`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(get.body).toMatchObject({ cleaningBufferMinutes: 30, checkinFrom: '06:00', checkinTo: '22:00', nightDesk: true, requireGuestId: true, managersSeeRevenue: false, minGuestAge: 18, minBookingHours: 3 });

      const patch = {
        cleaningBufferMinutes: 45,
        checkinFrom: '08:00',
        checkinTo: '20:30',
        nightDesk: false,
        requireGuestId: false,
        managersSeeRevenue: true,
        couplesWelcome: false,
        localIdAccepted: true,
        minGuestAge: 21,
        dailyReportEmail: false,
        whatsappAlerts: false,
        minBookingHours: 1,
      };
      const saved = await f.http().patch(`/properties/${property.id}/settings`).set('Authorization', `Bearer ${ownerToken}`).send(patch).expect(200);
      expect(saved.body).toMatchObject(patch);
      const again = await f.http().get(`/properties/${property.id}/settings`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(again.body).toMatchObject(patch);

      for (const bad of [{ cleaningBufferMinutes: 20 }, { minGuestAge: 26 }, { minGuestAge: 17 }, { minBookingHours: 4 }, { checkinFrom: '25:00' }, { checkinTo: '9pm' }]) {
        await f.http().patch(`/properties/${property.id}/settings`).set('Authorization', `Bearer ${ownerToken}`).send(bad).expect(400);
      }
    });
  });

  describe('super-admin settings (new M11 fields)', () => {
    it('reads and saves the pricing, stay and GST fields; refuses bad values and non-super-admins', async () => {
      const admin = await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN });
      const token = await f.tokenFor(admin);
      const get = await f.http().get('/super-admin/settings').set('Authorization', `Bearer ${token}`).expect(200);
      expect(get.body).toMatchObject({ maxStayDays: 7, hourlyRateMinPaise: 10_000, hourlyRateMaxPaise: 500_000, shortStayHoldMinutes: 10, gstThresholdPaise: 750_000, gstHourlyBasis: 'charged_amount' });
      expect(Number(get.body.dayToHourlyMinRatio)).toBe(4);
      expect(Number(get.body.gstLowPct)).toBe(5);
      expect(Number(get.body.gstHighPct)).toBe(18);
      expect(Number(get.body.walkInCommissionPct)).toBe(0);

      const patch = { maxStayDays: 10, hourlyRateMinPaise: 15_000, hourlyRateMaxPaise: 400_000, dayToHourlyMinRatio: 5, shortStayHoldMinutes: 15, gstThresholdPaise: 800_000, gstLowPct: 6, gstHighPct: 17, gstHourlyBasis: 'charged_amount', walkInCommissionPct: 0 };
      const saved = await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${token}`).send(patch).expect(200);
      expect(saved.body).toMatchObject({ maxStayDays: 10, hourlyRateMinPaise: 15_000, gstHourlyBasis: 'charged_amount', shortStayHoldMinutes: 15 });
      // walkInCommissionPct is capped at 0 until payouts net it (CTO review).
      expect(Number(saved.body.walkInCommissionPct)).toBe(0);

      // The new max stay applies to the public quote at once.
      const { property, room } = await world();
      await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours: 240 }).expect(200);

      for (const bad of [{ maxStayDays: 0 }, { gstHourlyBasis: 'whatever' }, { shortStayHoldMinutes: 2 }, { gstHighPct: 40 }, { walkInCommissionPct: 50 }]) {
        await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${token}`).send(bad).expect(400);
      }
      const plain = await f.createUser({ globalRole: GlobalRole.ADMIN });
      await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${await f.tokenFor(plain)}`).send({ maxStayDays: 7 }).expect(403);
    });
  });
});
