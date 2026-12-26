import { INestApplication } from '@nestjs/common';
import { GlobalRole, Property, RoomType } from '@prisma/client';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures, istAt, istDatePlus } from './utils/m11-fixtures';

/**
 * Commission: the super admin sets the platform default and, where needed,
 * a hotel's own rate. Real HTTP against Postgres. Room: ₹200/h, ₹1,000/day.
 */
describe('Hotel commission (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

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
  });

  async function world() {
    const owner = await f.createUser();
    const guest = await f.createUser();
    const property = await f.seedProperty(owner, { nightDesk: true });
    const room = await f.seedRoomType(property.id);
    return { owner, property, room, ownerToken: await f.tokenFor(owner), guestToken: await f.tokenFor(guest) };
  }

  function book(token: string, property: Property, room: RoomType, inDays: number) {
    return f
      .http()
      .post('/bookings')
      .set('Authorization', `Bearer ${token}`)
      .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: istAt(istDatePlus(inDays), 10).toISOString(), durationHours: 3, guestCount: 1 })
      .expect(201);
  }

  it("charges the hotel's own rate when the super admin sets one, and the default otherwise", async () => {
    const { property, room, ownerToken, guestToken } = await world();
    const admin = await f.tokenFor(await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN }));
    await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${admin}`).send({ commissionPct: 12 }).expect(200);

    const view = async () => (await f.http().get('/pricing/commission').query({ propertyId: property.id }).set('Authorization', `Bearer ${ownerToken}`).expect(200)).body;
    expect(await view()).toMatchObject({ commissionPct: 12, defaultPct: 12, isHotelRate: false });
    expect((await f.http().get('/pricing/commission').set('Authorization', `Bearer ${ownerToken}`).expect(200)).body).toMatchObject({ commissionPct: 12, isHotelRate: false });

    // 3 h × ₹200 = ₹600 base; 12% = ₹72.
    let id = (await book(guestToken, property, room, 2)).body.id;
    expect((await f.prisma.booking.findUniqueOrThrow({ where: { id } })).platformFeePaise).toBe(7_200);

    // Only the super admin sets a hotel's rate.
    await f.http().patch(`/super-admin/properties/${property.id}/commission`).set('Authorization', `Bearer ${ownerToken}`).send({ commissionPct: 5 }).expect(403);
    await f.http().patch(`/super-admin/properties/${property.id}/commission`).set('Authorization', `Bearer ${admin}`).send({ commissionPct: 31 }).expect(400);
    const set = await f.http().patch(`/super-admin/properties/${property.id}/commission`).set('Authorization', `Bearer ${admin}`).send({ commissionPct: 8.5 }).expect(200);
    expect(set.body).toMatchObject({ id: property.id, commissionPct: 8.5 });
    expect(await view()).toMatchObject({ commissionPct: 8.5, defaultPct: 12, isHotelRate: true });

    const dir = await f.http().get('/super-admin/properties').set('Authorization', `Bearer ${admin}`).expect(200);
    expect(dir.body.items.find((p: { id: string }) => p.id === property.id)).toMatchObject({ commissionPct: 8.5 });

    // New bookings take 8.5% = ₹51; the earlier booking keeps its ₹72.
    const firstId = id;
    id = (await book(guestToken, property, room, 3)).body.id;
    expect((await f.prisma.booking.findUniqueOrThrow({ where: { id } })).platformFeePaise).toBe(5_100);
    expect((await f.prisma.booking.findUniqueOrThrow({ where: { id: firstId } })).platformFeePaise).toBe(7_200);

    // Back to the default.
    await f.http().patch(`/super-admin/properties/${property.id}/commission`).set('Authorization', `Bearer ${admin}`).send({ commissionPct: null }).expect(200);
    expect(await view()).toMatchObject({ commissionPct: 12, isHotelRate: false });
  });

  it("keeps other people's hotels private", async () => {
    const { property } = await world();
    const stranger = await f.tokenFor(await f.createUser());
    await f.http().get('/pricing/commission').query({ propertyId: property.id }).set('Authorization', `Bearer ${stranger}`).expect(403);
    await f.http().get('/pricing/commission').expect(401);
  });

  it('keeps commission out of what guests, managers and staff see', async () => {
    const { property, room, ownerToken } = await world();
    const guestOnly = await f.tokenFor(await f.createUser());
    const manager = await f.createUser();
    await f.addRole(manager, property, 'MANAGER' as never);
    const managerToken = await f.tokenFor(manager);
    const leaks = (body: unknown) => /commission|ownerEarnings/i.test(JSON.stringify(body));

    // Public quote and start times: no commission.
    const quote = await f.http().post(`/public/properties/${property.id}/quote`).send({ roomTypeId: room.id, hours: 3 }).expect(200);
    expect(quote.body.totalPaise).toBeGreaterThan(0);
    expect(leaks(quote.body)).toBe(false);
    const slots = await f.http().get(`/public/properties/${property.id}/availability`).query({ roomTypeId: room.id, date: istDatePlus(1) }).expect(200);
    expect(leaks(slots.body)).toBe(false);

    // Price preview: the owner sees commission; a guest and a manager don't.
    const preview = (token: string) => f.http().post('/pricing/preview').set('Authorization', `Bearer ${token}`)
      .send({ hourlyRatePaise: 20_000, fulldayRatePaise: 100_000, hours: [3] }).expect(200);
    expect((await preview(ownerToken)).body.quotes[0]).toHaveProperty('commissionPct');
    expect(leaks((await preview(guestOnly)).body)).toBe(false);
    expect(leaks((await preview(managerToken)).body)).toBe(false);

    // Commission rate: the owner only.
    await f.http().get('/pricing/commission').query({ propertyId: property.id }).set('Authorization', `Bearer ${managerToken}`).expect(403);
    await f.http().get('/pricing/commission').set('Authorization', `Bearer ${guestOnly}`).expect(403);

    // The desk's walk-in prices show what the guest pays, without commission.
    const free = await f.http().get(`/owner/properties/${property.id}/desk/free-rooms`).query({ hours: 3 }).set('Authorization', `Bearer ${managerToken}`);
    if (free.status === 200) expect(leaks(free.body)).toBe(false);
  });
});
