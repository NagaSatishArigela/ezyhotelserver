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
  void ownerToken;
  void managerToken;
  void staffToken;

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
