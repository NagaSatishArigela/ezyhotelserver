import { INestApplication } from '@nestjs/common';
import { BookingStatus, Property, PropertyRole, RoomType, User } from '@prisma/client';
import { isInHouseRoomClash } from '../src/modules/desk/desk-actions.service';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures } from './utils/m11-fixtures';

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

  // Used by later blocks.
  void staffToken;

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
