import { INestApplication } from '@nestjs/common';
import { GlobalRole, Property, RoomType } from '@prisma/client';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures, istAt, istDatePlus } from './utils/m11-fixtures';

/**
 * GST by government norms (CA, Dec 28): slab by the price actually charged,
 * who pays the GST (a registered hotel, or EzyHotels under section 9(5)),
 * TCS and GST on commission. Real HTTP against Postgres.
 */
describe('GST by government norms (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9510000000);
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

  async function world(registered: boolean, room: Partial<RoomType> = {}) {
    const owner = await f.createUser();
    const guest = await f.createUser();
    const property = await f.seedProperty(owner, { nightDesk: true, gstRegistered: registered });
    const rt = await f.seedRoomType(property.id, room);
    return { owner, property, room: rt, guestToken: await f.tokenFor(guest) };
  }

  async function bookAndPay(token: string, property: Property, room: RoomType, hours: number, inDays = 2) {
    const b = await f
      .http()
      .post('/bookings')
      .set('Authorization', `Bearer ${token}`)
      .send({ propertyId: property.id, roomTypeId: room.id, checkInAt: istAt(istDatePlus(inDays), 10).toISOString(), durationHours: hours, guestCount: 1 })
      .expect(201);
    const order = await f.http().post(`/bookings/${b.body.id}/payment/order`).set('Authorization', `Bearer ${token}`).send({}).expect(201);
    const sim = await f.http().post(`/bookings/${b.body.id}/payment/simulate`).set('Authorization', `Bearer ${token}`).send({ orderId: order.body.orderId }).expect(201);
    await f.http().post(`/bookings/${b.body.id}/payment/verify`).set('Authorization', `Bearer ${token}`).send({ orderId: order.body.orderId, ...sim.body }).expect(201);
    return b.body.id as string;
  }

  async function owed(bookingId: string, account: string) {
    const rows = await f.prisma.ledgerEntry.findMany({ where: { refType: 'booking', refId: bookingId, account: account as never } });
    return rows.reduce((s, r) => s + (r.direction === 'credit' ? r.amountPaise : -r.amountPaise), 0);
  }

  it('registered hotel: it pays the GST; EzyHotels withholds 0.5% TCS and 18% GST on commission', async () => {
    const { property, room, guestToken } = await world(true);
    // 3 h × ₹200 = ₹600; GST 5% = ₹30; commission 15% = ₹90; GST on it = ₹16.20; TCS 0.5% = ₹3.
    const id = await bookAndPay(guestToken, property, room, 3);
    const b = await f.prisma.booking.findUniqueOrThrow({ where: { id } });
    expect(b).toMatchObject({ baseAmountPaise: 60_000, gstAmountPaise: 3_000, platformFeePaise: 9_000, gstLiability: 'hotel', tcsPaise: 300, commissionGstPaise: 1_620 });

    expect(await owed(id, 'owner_payable')).toBe(60_000 - 9_000 + 3_000 - 1_620 - 300);
    expect(await owed(id, 'gst_payable')).toBe(1_620);
    expect(await owed(id, 'tcs_payable')).toBe(300);

    const view = await f.http().get(`/bookings/${id}`).set('Authorization', `Bearer ${guestToken}`).expect(200);
    expect(view.body.gstPaidBy).toBe('hotel');
  });

  it('hotel not registered: EzyHotels pays the GST under section 9(5), no TCS', async () => {
    const { property, room, guestToken } = await world(false);
    const id = await bookAndPay(guestToken, property, room, 3);
    const b = await f.prisma.booking.findUniqueOrThrow({ where: { id } });
    expect(b).toMatchObject({ gstAmountPaise: 3_000, gstLiability: 'ezyhotels', tcsPaise: 0, commissionGstPaise: 1_620 });
    expect(await owed(id, 'gst_payable')).toBe(3_000 + 1_620);
    expect(await owed(id, 'tcs_payable')).toBe(0);
    expect(await owed(id, 'owner_payable')).toBe(60_000 - 9_000 - 1_620);
    const view = await f.http().get(`/bookings/${id}`).set('Authorization', `Bearer ${guestToken}`).expect(200);
    expect(view.body.gstPaidBy).toBe('ezyhotels');
  });

  it('the ₹7,500 test is on the price charged: a short stay in a ₹9,000 room is 5%, a full day 18%', async () => {
    const { property, room, guestToken } = await world(true, { hourlyRatePaise: 100_000, fulldayRatePaise: 900_000, count: 3 });
    const short = await f.prisma.booking.findUniqueOrThrow({ where: { id: await bookAndPay(guestToken, property, room, 3, 2) } });
    expect(short).toMatchObject({ baseAmountPaise: 300_000, gstAmountPaise: 15_000 });
    const day = await f.prisma.booking.findUniqueOrThrow({ where: { id: await bookAndPay(guestToken, property, room, 24, 4) } });
    expect(day).toMatchObject({ baseAmountPaise: 900_000, gstAmountPaise: 162_000 });
  });

  it('the super admin sets the rates and each hotel’s GST registration', async () => {
    const { property, room, guestToken } = await world(false);
    const admin = await f.tokenFor(await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN }));
    await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${admin}`).send({ tcsPct: 1, commissionGstPct: 12 }).expect(200);
    await f.http().patch('/super-admin/settings').set('Authorization', `Bearer ${admin}`).send({ tcsPct: 9 }).expect(400);
    const res = await f.http().patch(`/super-admin/properties/${property.id}/gst`).set('Authorization', `Bearer ${admin}`).send({ gstRegistered: true }).expect(200);
    expect(res.body.gstRegistered).toBe(true);

    const id = await bookAndPay(guestToken, property, room, 3);
    expect(await f.prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ gstLiability: 'hotel', tcsPaise: 600, commissionGstPaise: 1_080 });

    const owner = await f.tokenFor(await f.createUser());
    await f.http().patch(`/super-admin/properties/${property.id}/gst`).set('Authorization', `Bearer ${owner}`).send({ gstRegistered: false }).expect(403);
    const dir = await f.http().get('/super-admin/properties').set('Authorization', `Bearer ${admin}`).expect(200);
    expect(dir.body.items.find((p: { id: string }) => p.id === property.id)).toMatchObject({ gstRegistered: true });
  });
});
