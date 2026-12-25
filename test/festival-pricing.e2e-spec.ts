import { INestApplication } from '@nestjs/common';
import { GlobalRole, PropertyRole, Property, RoomType } from '@prisma/client';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures, errMsg, istAt, istDatePlus } from './utils/m11-fixtures';

/**
 * Festival prices: owner-set dated price rules. Real HTTP against Postgres.
 * Default room: ₹200/h, ₹1,000/day. +20% → ₹240/h, ₹1,200/day.
 */
describe('Festival prices (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9400000000);
  });

  afterAll(async () => {
    await f?.resetPlatformSettings();
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(f.prisma);
    await f.prisma.festivalDate.deleteMany({});
    await f.resetPlatformSettings();
    f.resetCounters();
  });

  async function world() {
    const owner = await f.createUser();
    const guest = await f.createUser();
    const property = await f.seedProperty(owner, { nightDesk: true });
    const room = await f.seedRoomType(property.id);
    return { owner, guest, property, room, ownerToken: await f.tokenFor(owner), guestToken: await f.tokenFor(guest) };
  }

  const rulesUrl = (p: Property) => `/owner/properties/${p.id}/price-rules`;

  async function superAdmin() {
    return f.tokenFor(await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN }));
  }

  function addRule(token: string, p: Property, body: Record<string, unknown>) {
    return f.http().post(rulesUrl(p)).set('Authorization', `Bearer ${token}`).send(body);
  }

  function quote(p: Property, room: RoomType, hours: number, checkInAt?: Date) {
    return f
      .http()
      .post(`/public/properties/${p.id}/quote`)
      .send({ roomTypeId: room.id, hours, ...(checkInAt ? { checkInAt: checkInAt.toISOString() } : {}) });
  }

  it('prices quotes, start times and bookings on festival dates, and the booking keeps its price', async () => {
    const { property, room, ownerToken, guestToken } = await world();
    const day = istDatePlus(3);
    const created = await addRule(ownerToken, property, { name: 'Diwali', startsOn: day, endsOn: day, mode: 'percent', percent: 20 }).expect(201);
    expect(created.body.prices[0]).toMatchObject({
      normal: { hourlyRatePaise: 20_000, fulldayRatePaise: 100_000 },
      festival: { hourlyRatePaise: 24_000, fulldayRatePaise: 120_000 },
    });

    // Quote on the festival date vs the day before.
    const fest = await quote(property, room, 3, istAt(day, 10)).expect(200);
    expect(fest.body).toMatchObject({ basePaise: 72_000, festival: { name: 'Diwali' }, normalTotalPaise: 63_000 });
    const before = await quote(property, room, 3, istAt(istDatePlus(2), 10)).expect(200);
    expect(before.body).toMatchObject({ basePaise: 60_000, festival: null, normalTotalPaise: null });

    // The full-day cap holds at the festival day price.
    expect((await quote(property, room, 12, istAt(day, 10)).expect(200)).body).toMatchObject({ basePaise: 120_000, capApplied: true });

    // Start times show the festival "from" price.
    const slots = await f.http().get(`/public/properties/${property.id}/availability`).query({ roomTypeId: room.id, date: day }).expect(200);
    expect(slots.body.festival).toEqual({ name: 'Diwali' });
    expect(slots.body.slots[0].fromPricePaise).toBe(72_000);

    // Booking on the festival date is charged the festival price.
    const booked = await f
      .http()
      .post('/bookings')
      .set('Authorization', `Bearer ${guestToken}`)
      .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: istAt(day, 10).toISOString(), durationHours: 3, guestCount: 1 })
      .expect(201);
    const id = booked.body.id ?? booked.body.booking?.id;
    let row = await f.prisma.booking.findUniqueOrThrow({ where: { id } });
    expect(row.baseAmountPaise).toBe(72_000);
    expect(row.pricingSnapshot).toMatchObject({ hourlyRatePaise: 24_000, priceRule: { name: 'Diwali' } });

    // Changing the rule later doesn't touch the booking.
    await f.http().patch(`${rulesUrl(property)}/${created.body.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ percent: 30 }).expect(200);
    row = await f.prisma.booking.findUniqueOrThrow({ where: { id } });
    expect(row.baseAmountPaise).toBe(72_000);
    expect((await quote(property, room, 3, istAt(day, 10)).expect(200)).body.basePaise).toBe(78_000);
  });

  it('refuses more than 50% above normal, past dates, overlaps and fixed prices above the limit', async () => {
    const { property, room, ownerToken } = await world();
    const day = istDatePlus(5);
    expect(errMsg(await addRule(ownerToken, property, { name: 'Too much', startsOn: day, endsOn: day, mode: 'percent', percent: 25 }).expect(400))).toMatch(/ready-made increases: 10%, 20% or 30%/);
    expect(errMsg(await addRule(ownerToken, property, { name: 'Gone', startsOn: istDatePlus(-3), endsOn: istDatePlus(-2), mode: 'percent', percent: 10 }).expect(400))).toMatch(/already passed/);
    expect(
      errMsg(
        await addRule(ownerToken, property, { name: 'Fixed', roomTypeId: room.id, startsOn: day, endsOn: day, mode: 'fixed', hourlyRatePaise: 31_000 }).expect(400),
      ),
    ).toMatch(/at most 50% above normal/);

    await addRule(ownerToken, property, { name: 'Holi', startsOn: day, endsOn: istDatePlus(6), mode: 'percent', percent: 10 }).expect(201);
    expect(errMsg(await addRule(ownerToken, property, { name: 'Clash', startsOn: istDatePlus(6), endsOn: istDatePlus(7), mode: 'percent', percent: 10 }).expect(409))).toMatch(/overlap "Holi"/);

    // A rule for one room type may sit inside an every-room rule, and wins on its dates.
    await addRule(ownerToken, property, { name: 'Suite Holi', roomTypeId: room.id, startsOn: day, endsOn: day, mode: 'fixed', fulldayRatePaise: 150_000 }).expect(201);
    expect((await quote(property, room, 24, istAt(day, 10)).expect(200)).body).toMatchObject({ basePaise: 150_000, festival: { name: 'Suite Holi' } });
    expect((await quote(property, room, 24, istAt(istDatePlus(6), 10)).expect(200)).body).toMatchObject({ basePaise: 110_000, festival: { name: 'Holi' } });
  });

  it('lets the manager view but only the owner change, and keeps other hotels out', async () => {
    const { property, ownerToken } = await world();
    const manager = await f.createUser();
    await f.addRole(manager, property, PropertyRole.MANAGER);
    const managerToken = await f.tokenFor(manager);
    const day = istDatePlus(4);

    await f.http().get(rulesUrl(property)).set('Authorization', `Bearer ${managerToken}`).expect(200);
    await addRule(managerToken, property, { name: 'Nope', startsOn: day, endsOn: day, mode: 'percent', percent: 10 }).expect(403);

    const other = await world();
    await f.http().get(rulesUrl(property)).set('Authorization', `Bearer ${other.ownerToken}`).expect(403);
    const rule = await addRule(ownerToken, property, { name: 'Ours', startsOn: day, endsOn: day, mode: 'percent', percent: 10 }).expect(201);
    await f.http().delete(`${rulesUrl(other.property)}/${rule.body.id}`).set('Authorization', `Bearer ${other.ownerToken}`).expect(404);
    await f.http().get(rulesUrl(property)).expect(401);
  });

  it('switches a ready-made festival on and off', async () => {
    const { property, ownerToken } = await world();
    const admin = await superAdmin();
    const startsOn = istDatePlus(20);
    const endsOn = istDatePlus(22);
    const fest = await f.http().post('/super-admin/festival-dates').set('Authorization', `Bearer ${admin}`)
      .send({ name: 'Test Festival 2027', startsOn, endsOn }).expect(201);
    expect(fest.body).toMatchObject({ key: 'test-festival-2027', name: 'Test Festival 2027', startsOn, endsOn, isActive: true });
    // A past festival is not offered to owners.
    await f.prisma.festivalDate.create({ data: { key: 'gone', name: 'Gone', startsOn: new Date('2026-01-01'), endsOn: new Date('2026-01-02') } });

    const list = await f.http().get(rulesUrl(property)).set('Authorization', `Bearer ${ownerToken}`).expect(200);
    expect(list.body).toMatchObject({ maxRaisePct: 50, presetPercents: [10, 20, 30], defaultPresetPercent: 10 });
    expect(list.body.presets.map((p: { key: string }) => p.key)).toEqual(['test-festival-2027']);
    expect(list.body.presets[0]).toMatchObject({ startsOn, endsOn, enabled: false });

    const url = `${rulesUrl(property)}/presets/test-festival-2027`;
    const on = await f.http().put(url).set('Authorization', `Bearer ${ownerToken}`).send({}).expect(200);
    expect(on.body).toMatchObject({ name: 'Test Festival 2027', mode: 'percent', percent: 10, roomTypeId: null, presetKey: 'test-festival-2027' });
    // Switching on again is harmless; a ready-made percent updates it, any other is refused.
    const again = await f.http().put(url).set('Authorization', `Bearer ${ownerToken}`).send({ percent: 30 }).expect(200);
    expect(again.body).toMatchObject({ id: on.body.id, percent: 30 });
    await f.http().put(url).set('Authorization', `Bearer ${ownerToken}`).send({ percent: 25 }).expect(400);

    const after = await f.http().get(rulesUrl(property)).set('Authorization', `Bearer ${ownerToken}`).expect(200);
    expect(after.body.presets[0]).toMatchObject({ enabled: true, ruleId: on.body.id });
    expect(after.body.rules).toHaveLength(1);

    await f.http().delete(url).set('Authorization', `Bearer ${ownerToken}`).expect(200);
    expect((await f.http().get(rulesUrl(property)).set('Authorization', `Bearer ${ownerToken}`).expect(200)).body.rules).toHaveLength(0);
    await f.http().put(`${rulesUrl(property)}/presets/no-such-festival`).set('Authorization', `Bearer ${ownerToken}`).send({}).expect(404);
  });

  it("follows the super admin's ready-made increases and limit", async () => {
    const { property, room, ownerToken } = await world();
    const admin = await superAdmin();
    const day = istDatePlus(6);

    // Owners and admins can't change festival settings or dates.
    await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${ownerToken}`).send({ festivalMaxRaisePct: 90 }).expect(403);
    await f.http().post('/super-admin/festival-dates').set('Authorization', `Bearer ${ownerToken}`).send({ name: 'X', startsOn: day, endsOn: day }).expect(403);

    // A ready-made increase above the limit is refused.
    expect(errMsg(await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${admin}`)
      .send({ festivalMaxRaisePct: 30, festivalPresetPercents: [15, 40] }).expect(400))).toMatch(/above the 30% limit \(40%\)/);
    const saved = await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${admin}`)
      .send({ festivalMaxRaisePct: 30, festivalPresetPercents: [25, 15] }).expect(200);
    expect(saved.body).toMatchObject({ festivalMaxRaisePct: 30, festivalPresetPercents: [15, 25] });

    await addRule(ownerToken, property, { name: 'Old 20', startsOn: day, endsOn: day, mode: 'percent', percent: 20 }).expect(400);
    await addRule(ownerToken, property, { name: 'Ready 25', startsOn: day, endsOn: day, mode: 'percent', percent: 25 }).expect(201);
    expect((await quote(property, room, 3, istAt(day, 10)).expect(200)).body.basePaise).toBe(75_000);

    // The owner's own price must stay within the new 30% limit (₹200 → at most ₹260),
    // and the day price must still be at least 4× the hourly price (₹1,000 → ₹250 an hour).
    const other = istDatePlus(8);
    expect(errMsg(await addRule(ownerToken, property, { name: 'Own', roomTypeId: room.id, startsOn: other, endsOn: other, mode: 'fixed', hourlyRatePaise: 27_000 }).expect(400)))
      .toMatch(/at most 30% above normal/);
    await addRule(ownerToken, property, { name: 'Own', roomTypeId: room.id, startsOn: other, endsOn: other, mode: 'fixed', hourlyRatePaise: 25_000 }).expect(201);

    // Lowering the limit later caps prices already set.
    await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${admin}`).send({ festivalMaxRaisePct: 20, festivalPresetPercents: [10] }).expect(200);
    expect((await quote(property, room, 3, istAt(day, 10)).expect(200)).body.basePaise).toBe(72_000);
  });

  it('lets the super admin edit and remove festival dates', async () => {
    const admin = await superAdmin();
    const d1 = istDatePlus(30);
    const created = await f.http().post('/super-admin/festival-dates').set('Authorization', `Bearer ${admin}`)
      .send({ name: 'Bonalu', startsOn: d1, endsOn: d1 }).expect(201);
    const dupe = await f.http().post('/super-admin/festival-dates').set('Authorization', `Bearer ${admin}`)
      .send({ name: 'Bonalu', startsOn: d1, endsOn: d1 }).expect(201);
    expect(dupe.body.key).toBe('bonalu-2');
    expect(errMsg(await f.http().post('/super-admin/festival-dates').set('Authorization', `Bearer ${admin}`)
      .send({ name: 'Backwards', startsOn: istDatePlus(5), endsOn: istDatePlus(4) }).expect(400))).toMatch(/end date/);

    const edited = await f.http().patch(`/super-admin/festival-dates/${created.body.id}`).set('Authorization', `Bearer ${admin}`)
      .send({ endsOn: istDatePlus(31), isActive: false }).expect(200);
    expect(edited.body).toMatchObject({ endsOn: istDatePlus(31), isActive: false });
    const all = await f.http().get('/super-admin/festival-dates').set('Authorization', `Bearer ${admin}`).expect(200);
    expect(all.body.map((x: { key: string }) => x.key).sort()).toEqual(['bonalu', 'bonalu-2']);
    await f.http().delete(`/super-admin/festival-dates/${dupe.body.id}`).set('Authorization', `Bearer ${admin}`).expect(200);
    await f.http().delete(`/super-admin/festival-dates/${dupe.body.id}`).set('Authorization', `Bearer ${admin}`).expect(404);
  });
});
