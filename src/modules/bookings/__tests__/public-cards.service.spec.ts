import { BadRequestException } from '@nestjs/common';
import { BookingPolicy, BookingStatus } from '@prisma/client';
import { PublicCardsService } from '../public-cards.service';

// Fixed clock: 2027-01-02 08:00 UTC (1:30 PM IST). Check-in 09:00 UTC = 2:30 PM IST.
const NOW = new Date('2027-01-02T08:00:00.000Z');
const CHECK_IN = '2027-01-02T09:00:00.000Z';

function property(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: 'approved',
    isActive: true,
    bookingPolicy: BookingPolicy.both,
    minBookingHours: 2,
    cleaningBufferMinutes: 30,
    checkinFrom: '06:00',
    checkinTo: '22:00',
    nightDesk: false,
    couplesWelcome: true,
    localIdAccepted: false,
    commissionPctOverride: null,
    ...overrides,
  };
}

function room(id: string, propertyId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    propertyId,
    count: 1,
    outOfOrderCount: 0,
    isPaused: false,
    hourlyRatePaise: 30000,
    fulldayRatePaise: 180000,
    ...overrides,
  };
}

function setup(opts: {
  properties: ReturnType<typeof property>[];
  rooms: ReturnType<typeof room>[];
  bookings?: Record<string, { checkInAt: Date; checkOutAt: Date; blockedUntil: Date; status: BookingStatus }[]>;
  ratings?: { propertyId: string; _avg: { displayScore: number | null }; _count: { _all: number } }[];
}) {
  const prisma = {
    property: { findMany: jest.fn().mockResolvedValue(opts.properties) },
    roomType: { findMany: jest.fn().mockResolvedValue(opts.rooms) },
    review: { groupBy: jest.fn().mockResolvedValue(opts.ratings ?? []) },
    booking: {
      findMany: jest.fn().mockImplementation(({ where }: { where: { roomTypeId: string } }) =>
        Promise.resolve(opts.bookings?.[where.roomTypeId] ?? []),
      ),
    },
  };
  const pricing = {
    configFor: jest.fn().mockResolvedValue({ minBookingHours: 1, maxStayDays: 7 }),
    roomOn: jest.fn().mockImplementation((r: unknown) => Promise.resolve({ room: r, rule: null })),
    // 5% GST on hourly rate × hours, for the test only.
    quoteWith: jest.fn().mockImplementation((_cfg: unknown, r: { hourlyRatePaise: number }, hours: number) => ({
      totalPaise: Math.round(r.hourlyRatePaise * hours * 1.05),
    })),
  };
  const service = new PublicCardsService(prisma as never, pricing as never);
  return { service, prisma, pricing };
}

describe(PublicCardsService.name, () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
  afterEach(() => jest.useRealTimers());

  it('prices a free hotel with GST and returns its policies', async () => {
    const { service } = setup({
      properties: [property('p1', { couplesWelcome: false, localIdAccepted: true })],
      rooms: [room('r1', 'p1'), room('r2', 'p1', { hourlyRatePaise: 20000 })],
    });
    const result = await service.cards(['p1'], CHECK_IN, 3);
    expect(result.cards).toHaveLength(1);
    const [card] = result.cards;
    expect(card).toEqual(
      expect.objectContaining({ propertyId: 'p1', couplesWelcome: false, localIdAccepted: true, minStayHours: 2 }),
    );
    // Cheapest free room type: 3 × ₹200 + 5%.
    expect(card.stay).toEqual({ roomTypeId: 'r2', free: true, totalPaise: 63000, problem: null, nextFreeAt: null });
    expect(card.strip.full).toEqual([]);
    expect(card.strip.from).toBe('2027-01-02T07:00:00.000Z');
    expect(card.strip.to).toBe('2027-01-03T07:00:00.000Z');
  });

  it('gives the next free time and the booked period when the room is taken', async () => {
    const { service } = setup({
      properties: [property('p1')],
      rooms: [room('r1', 'p1')],
      bookings: {
        r1: [
          {
            checkInAt: new Date('2027-01-02T08:30:00.000Z'),
            checkOutAt: new Date('2027-01-02T11:30:00.000Z'),
            blockedUntil: new Date('2027-01-02T12:00:00.000Z'),
            status: BookingStatus.confirmed,
          },
        ],
      },
    });
    const [card] = (await service.cards(['p1'], CHECK_IN, 3)).cards;
    expect(card.stay.free).toBe(false);
    expect(card.stay.totalPaise).toBe(94500);
    expect(card.stay.nextFreeAt).toBe('2027-01-02T12:00:00.000Z');
    expect(card.strip.full).toEqual([{ start: '2027-01-02T08:30:00.000Z', end: '2027-01-02T12:00:00.000Z' }]);
  });

  it('is not free outside the check-in hours unless there is a night desk', async () => {
    // 17:30 UTC = 11:00 PM IST, after the 10 PM desk close.
    const late = '2027-01-02T17:30:00.000Z';
    const closed = setup({ properties: [property('p1')], rooms: [room('r1', 'p1')] });
    expect((await closed.service.cards(['p1'], late, 3)).cards[0].stay.free).toBe(false);
    const open = setup({ properties: [property('p1', { nightDesk: true })], rooms: [room('r1', 'p1')] });
    expect((await open.service.cards(['p1'], late, 3)).cards[0].stay.free).toBe(true);
  });

  it('explains a stay shorter than the hotel minimum and prices nothing', async () => {
    const { service } = setup({ properties: [property('p1', { minBookingHours: 3 })], rooms: [room('r1', 'p1')] });
    const [card] = (await service.cards(['p1'], CHECK_IN, 2)).cards;
    expect(card.stay.free).toBe(false);
    expect(card.stay.totalPaise).toBeNull();
    expect(card.stay.problem).toEqual(expect.any(String));
  });

  it('shows a rating only from five published reviews, and keeps the caller order', async () => {
    const { service, prisma } = setup({
      properties: [property('p1'), property('p2')],
      rooms: [room('r1', 'p1'), room('r2', 'p2')],
      ratings: [
        { propertyId: 'p1', _avg: { displayScore: 4.26 }, _count: { _all: 12 } },
        { propertyId: 'p2', _avg: { displayScore: 5 }, _count: { _all: 2 } },
      ],
    });
    const result = await service.cards(['p2', 'p1', 'missing'], CHECK_IN, 3);
    expect(result.cards.map((c) => c.propertyId)).toEqual(['p2', 'p1']);
    expect(result.cards[0].rating).toEqual({ average: null, count: 2 });
    expect(result.cards[1].rating).toEqual({ average: 4.3, count: 12 });
    expect(prisma.property.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['p2', 'p1', 'missing'] }, status: 'approved', isActive: true },
    });
  });

  it('skips paused room types', async () => {
    const { service } = setup({
      properties: [property('p1')],
      rooms: [room('r1', 'p1', { isPaused: true, hourlyRatePaise: 10000 }), room('r2', 'p1')],
    });
    expect((await service.cards(['p1'], CHECK_IN, 3)).cards[0].stay.roomTypeId).toBe('r2');
  });

  it('refuses a check-in that is not on the hour or half hour', async () => {
    const { service } = setup({ properties: [], rooms: [] });
    await expect(service.cards(['p1'], '2027-01-02T09:10:00.000Z', 3)).rejects.toBeInstanceOf(BadRequestException);
  });
});
