import {
  alreadyChargedBase,
  dueTotal,
  extensionRates,
  uncollectedAdminExtensions,
} from '../extension-pricing';

describe('extension pricing helpers', () => {
  const room = { hourlyRatePaise: 30000, fulldayRatePaise: 150000 };

  it('uses the booking snapshot rates and falls back to the room when missing', () => {
    expect(extensionRates({ pricingSnapshot: { hourlyRatePaise: 20000, fulldayRatePaise: 100000 } }, room)).toEqual({
      hourlyRatePaise: 20000,
      fulldayRatePaise: 100000,
    });
    expect(extensionRates({ pricingSnapshot: null }, room)).toEqual(room);
    expect(extensionRates({ pricingSnapshot: { model: 'x' } }, room)).toEqual(room);
    // A snapshot of a room with no day price keeps the null (no cap).
    expect(extensionRates({ pricingSnapshot: { hourlyRatePaise: 20000, fulldayRatePaise: null } }, room)).toEqual({
      hourlyRatePaise: 20000,
      fulldayRatePaise: null,
    });
  });

  it('alreadyChargedBase = base + desk + admin extension amounts (guest extensions are already in base)', async () => {
    const db: any = { bookingExtension: { aggregate: jest.fn(async () => ({ _sum: { amountPaise: 45000 } })) } };
    await expect(alreadyChargedBase(db, { id: 'b1', baseAmountPaise: 60000 })).resolves.toBe(105000);
    expect(db.bookingExtension.aggregate.mock.calls[0][0].where).toEqual({ bookingId: 'b1', actor: { in: ['desk', 'admin'] } });
    db.bookingExtension.aggregate.mockResolvedValue({ _sum: { amountPaise: null } });
    await expect(alreadyChargedBase(db, { id: 'b1', baseAmountPaise: 60000 })).resolves.toBe(60000);
  });

  it('amount due = admin extensions with no desk payment pointing at them', async () => {
    const db: any = {
      bookingExtension: {
        findMany: jest.fn(async () => [
          { id: 'e1', bookingId: 'b1', amountPaise: 20000, gstPaise: 1000, platformFeePaise: 0 },
          { id: 'e2', bookingId: 'b1', amountPaise: 40000, gstPaise: 2000, platformFeePaise: 0 },
          { id: 'e3', bookingId: 'b2', amountPaise: 0, gstPaise: 0, platformFeePaise: 0 },
        ]),
      },
      deskPayment: { findMany: jest.fn(async () => [{ extensionId: 'e1' }]) },
    };
    const due = await uncollectedAdminExtensions(db, ['b1', 'b2']);
    expect(dueTotal(due.get('b1'))).toBe(42000);
    expect(due.get('b2')).toBeUndefined();
    expect(dueTotal(undefined)).toBe(0);
    await expect(uncollectedAdminExtensions(db, [])).resolves.toEqual(new Map());
  });
});
