import { BadRequestException, ConflictException, ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GlobalRole, PropertyRole } from '@prisma/client';
import { DOMAIN_EVENTS } from '../../../common/events/domain-events';
import { PROPERTY_ROLES_KEY } from '../../auth/decorators/property-roles.decorator';
import { PropertyRoleGuard } from '../../auth/guards/property-role.guard';
import { BookingsRepository } from '../../bookings/bookings.repository';
import { PricingService } from '../../bookings/pricing/pricing.service';
import { LedgerService } from '../../finance/ledger.service';
import { DeskActionsService } from '../desk-actions.service';
import { DeskBoardService } from '../desk-board.service';
import { DeskRoomsController } from '../desk-rooms.controller';
import { DeskRepository } from '../desk.repository';

const PROP = '11111111-1111-1111-1111-111111111111';
const OTHER_PROP = '22222222-2222-2222-2222-222222222222';
const RT = '33333333-3333-3333-3333-333333333333';
const BK = '44444444-4444-4444-4444-444444444444';
const HOUR = 3_600_000;
const MIN = 60_000;
const manager = { id: 'user-mgr', globalRole: GlobalRole.USER };

function makeProperty(o: Record<string, unknown> = {}): any {
  return {
    id: PROP,
    name: 'Sample Property',
    ownerId: 'user-owner',
    status: 'approved',
    isActive: true,
    gstRegistered: true,
    minBookingHours: 3,
    cleaningBufferMinutes: 30,
    requireGuestId: true,
    managersSeeRevenue: false,
    ...o,
  };
}

function makeRoomType(o: Record<string, unknown> = {}): any {
  return {
    id: RT,
    propertyId: PROP,
    type: 'ac',
    count: 6,
    hourlyRatePaise: 40000,
    fulldayRatePaise: 260000,
    maxOccupancy: 3,
    outOfOrderCount: 0,
    outOfOrderReason: null,
    isPaused: false,
    ...o,
  };
}

function makeBooking(o: Record<string, unknown> = {}): any {
  const now = Date.now();
  return {
    id: BK,
    bookingRef: 'PPH-B-AAAA',
    propertyId: PROP,
    roomTypeId: RT,
    ownerId: 'user-owner',
    guestId: 'user-guest',
    source: 'app',
    bookingType: 'hourly',
    checkInAt: new Date(now - 5 * MIN),
    checkOutAt: new Date(now + 3 * HOUR - 5 * MIN),
    blockedUntil: new Date(now + 3 * HOUR + 25 * MIN),
    durationHours: 3,
    guestCount: 2,
    guestName: 'Ravi K',
    guestPhone: '9848012345',
    baseAmountPaise: 120000,
    gstAmountPaise: 6000,
    platformFeePaise: 18000,
    totalAmountPaise: 126000,
    gstRatePct: 5,
    status: 'confirmed',
    paymentStatus: 'success',
    qrCode: 'qr-token',
    roomNumber: null,
    formCStatus: 'not_needed',
    guestIdLast4Encrypted: null,
    refundAmountPaise: null,
    isFlagged: false,
    flagType: null,
    flagNotes: null,
    createdAt: new Date(now - HOUR),
    updatedAt: new Date(now - HOUR),
    ...o,
  };
}

function makePrisma(state: { booking: any; property: any; roomType: any; settings?: Record<string, unknown> }) {
  const prisma: any = {
    priceRule: { findMany: jest.fn(async () => (state as any).priceRules ?? []) },
    booking: {
      findFirst: jest.fn(async (args: any) => {
        const w = args.where;
        if (w.roomNumber) return null; // no room clash unless a test overrides
        if (w.qrCode) return state.booking && state.booking.qrCode === w.qrCode ? state.booking : null;
        return state.booking && w.id === state.booking.id && w.propertyId === state.booking.propertyId ? state.booking : null;
      }),
      findUnique: jest.fn(async (args: any) =>
        state.booking && args.where.id === state.booking.id ? { ...state.booking, ...(state.booking.__updated ?? {}) } : null,
      ),
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(async (args: any) => {
        if (state.booking) state.booking.__updated = { ...(state.booking.__updated ?? {}), ...args.data };
        return { count: 1 };
      }),
      update: jest.fn(async (args: any) => ({ ...state.booking, ...args.data })),
      create: jest.fn(async (args: any) => ({ id: 'bk-new', createdAt: new Date(), updatedAt: new Date(), ...args.data })),
      count: jest.fn(async () => 0),
      aggregate: jest.fn(async () => ({ _sum: { totalAmountPaise: 0, refundAmountPaise: 0 } })),
    },
    roomType: {
      findFirst: jest.fn(async (args: any) =>
        state.roomType && args.where.id === state.roomType.id && args.where.propertyId === state.roomType.propertyId ? state.roomType : null,
      ),
      findUnique: jest.fn(async () => state.roomType),
      findMany: jest.fn(async () => (state.roomType ? [state.roomType] : [])),
      update: jest.fn(async (args: any) => ({ ...state.roomType, ...args.data })),
    },
    property: { findUnique: jest.fn(async (args: any) => (args.where.id === state.property.id ? state.property : null)) },
    user: { findUnique: jest.fn(async (args: any) => (args.where.id ? { name: 'Suresh M', phone: '9912144567' } : null)) },
    userPropertyRole: {
      findFirst: jest.fn(async () => ({ role: PropertyRole.MANAGER })),
      findMany: jest.fn(async (args: any) => (args.where.userId === 'user-staff' ? [{ role: PropertyRole.STAFF }] : [{ role: PropertyRole.MANAGER }])),
    },
    platformSettings: {
      upsert: jest.fn(async () => ({
        commissionPct: 15,
        walkInCommissionPct: 0,
        minBookingHours: 1,
        maxStayDays: 7,
        shortStayHoldMinutes: 10,
        hourlyRateMinPaise: 10000,
        hourlyRateMaxPaise: 500000,
        dayToHourlyMinRatio: 4,
        gstThresholdPaise: 750000,
        gstLowPct: 5,
        gstHighPct: 18,
        gstHourlyBasis: 'room_day_price',
        ...(state.settings ?? {}),
      })),
    },
    bookingActivity: {
      create: jest.fn(async (args: any) => ({ id: 'act-1', ...args.data })),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
    bookingNote: { create: jest.fn(async (args: any) => ({ id: 'note-1', ...args.data })), findMany: jest.fn(async () => []) },
    bookingExtension: {
      create: jest.fn(async (args: any) => ({ id: 'ext-12345678', ...args.data })),
      aggregate: jest.fn(async () => ({ _sum: { amountPaise: null } })),
      findMany: jest.fn(async () => []),
    },
    deskPayment: {
      create: jest.fn(async (args: any) => ({ id: 'dp-1', ...args.data })),
      findMany: jest.fn(async () => []),
      aggregate: jest.fn(async () => ({ _sum: { amountPaise: 0 } })),
    },
    ledgerEntry: { createMany: jest.fn(async () => ({ count: 2 })), findMany: jest.fn(async () => []) },
    anomaly: { create: jest.fn(async (args: any) => ({ id: 'an-1', ...args.data })) },
    dayClose: { findUnique: jest.fn(async () => null), create: jest.fn(async (args: any) => ({ id: 'dc-1', createdAt: new Date(), ...args.data })) },
    shiftHandover: { findFirst: jest.fn(async () => null), create: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(async () => []),
  };
  prisma.$transaction = jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)));
  return prisma;
}

function setup(over: { booking?: any; property?: any; roomType?: any; settings?: Record<string, unknown> } = {}) {
  const state = {
    booking: 'booking' in over ? over.booking : makeBooking(),
    property: over.property ?? makeProperty(),
    roomType: over.roomType ?? makeRoomType(),
    settings: over.settings,
  };
  const prisma = makePrisma(state);
  const crypto: any = { encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, '') };
  const repo = new DeskRepository(prisma, crypto);
  const pricing = new PricingService(prisma);
  const ledger = new LedgerService(prisma);
  const events: any = { emit: jest.fn() };
  const actions = new DeskActionsService(prisma, repo, new BookingsRepository(prisma), pricing, ledger, events);
  const board = new DeskBoardService(prisma, repo, pricing);
  return { state, prisma, actions, board, events };
}

function legsOf(prisma: any, call = 0): Array<[string, string, number, string | null]> {
  return prisma.ledgerEntry.createMany.mock.calls[call][0].data.map((l: any) => [l.account, l.direction, l.amountPaise, l.memo]);
}

function balanced(legs: Array<[string, string, number, string | null]>): boolean {
  const d = legs.filter((l) => l[1] === 'debit').reduce((s, l) => s + l[2], 0);
  const c = legs.filter((l) => l[1] === 'credit').reduce((s, l) => s + l[2], 0);
  return d === c;
}

const checkInDto = (o: Record<string, unknown> = {}): any => ({
  roomNumber: '104',
  guestIdType: 'aadhaar',
  guestIdLast4: '3310',
  nationality: 'Indian',
  guestCount: 2,
  idSeen: true,
  ...o,
});

describe('DeskActionsService.checkIn', () => {
  it('checks in, encrypts the last 4, clears the QR and writes History', async () => {
    const { actions, prisma, events } = setup();
    const out: any = await actions.checkIn(PROP, BK, checkInDto({ qrCode: 'qr-token' }), manager);
    const data = prisma.booking.updateMany.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'checked_in', roomNumber: '104', qrCode: null, guestIdLast4Encrypted: 'enc:3310', formCStatus: 'not_needed' });
    expect(prisma.booking.updateMany.mock.calls[0][0].where).toMatchObject({ id: BK, propertyId: PROP, status: 'confirmed' });
    expect(prisma.bookingActivity.create.mock.calls[0][0].data).toMatchObject({
      action: 'checked_in',
      actorName: 'Suresh M',
      details: 'Checked in · room 104 · ID recorded: Aadhaar',
    });
    expect(out.qrCode).toBeUndefined();
    expect(out.guestIdLast4Encrypted).toBeUndefined();
    expect(out.guestIdMasked).toBe('••3310');
    expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_CHECKED_IN, expect.objectContaining({ bookingId: BK }));
  });

  it.each([
    [{ roomNumber: '  ' }, 'Enter the room number you are giving the guest.'],
    [{ guestIdLast4: '33' }, 'Enter the last 4 digits of the ID (numbers only).'],
    [{ idSeen: false }, 'Confirm you have seen the original ID.'],
    [{ guestCount: 4 }, 'Adults must be between 1 and 3.'],
    [{ nationality: 'Germany' }, 'Foreign guests must show a passport.'],
  ])('rejects %j with the prototype message', async (patch: any, message: any) => {
    const { actions, prisma } = setup();
    await expect(actions.checkIn(PROP, BK, checkInDto(patch), manager)).rejects.toThrow(message);
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  it('foreign guest with a passport → Form C pending', async () => {
    const { actions, prisma } = setup();
    await actions.checkIn(PROP, BK, checkInDto({ nationality: 'Germany', guestIdType: 'passport', guestIdLast4: '7731' }), manager);
    expect(prisma.booking.updateMany.mock.calls[0][0].data).toMatchObject({
      guestIdType: 'passport',
      nationality: 'Germany',
      formCStatus: 'pending',
    });
  });

  it('room number already given to an in-house guest → 409', async () => {
    const { actions, prisma } = setup();
    const base = prisma.booking.findFirst.getMockImplementation();
    prisma.booking.findFirst.mockImplementation(async (args: any) =>
      args.where.roomNumber ? { guestName: 'Lakshmi N' } : base(args),
    );
    const p = actions.checkIn(PROP, BK, checkInDto({ roomNumber: '104 ' }), manager);
    await expect(p).rejects.toBeInstanceOf(ConflictException);
    await expect(actions.checkIn(PROP, BK, checkInDto(), manager)).rejects.toThrow('Room 104 is occupied by Lakshmi N. Pick another room.');
    const clashQuery = prisma.booking.findFirst.mock.calls.find((c: any[]) => c[0].where.roomNumber)[0].where;
    expect(clashQuery).toMatchObject({ propertyId: PROP, status: 'checked_in', roomNumber: { equals: '104', mode: 'insensitive' } });
  });

  it('takes the room-type lock, then the room-number lock, before reading; maps the backstop index to the room 409', async () => {
    const { actions, prisma } = setup();
    await actions.checkIn(PROP, BK, checkInDto(), manager);
    const lockKeys = prisma.$executeRaw.mock.calls.map((c: any[]) => c.slice(1).join('|'));
    expect(lockKeys[0]).toBe(RT);
    expect(lockKeys[1]).toBe(`rooms:${PROP}`);
    expect(prisma.$transaction.mock.calls[0][1]).toMatchObject({ isolationLevel: 'ReadCommitted', timeout: 10_000, maxWait: 5_000 });

    const s2 = setup();
    s2.prisma.booking.updateMany.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: 'bookings_property_in_house_room_key' } }),
    );
    await expect(s2.actions.checkIn(PROP, BK, checkInDto(), manager)).rejects.toThrow('Room 104 is occupied by another guest. Pick another room.');
  });

  it('wrong or used QR is refused', async () => {
    const { actions } = setup();
    await expect(actions.checkIn(PROP, BK, checkInDto({ qrCode: 'other' }), manager)).rejects.toThrow('This QR does not match this booking.');
    const s2 = setup({ booking: makeBooking({ qrCode: null }) });
    await expect(s2.actions.checkIn(PROP, BK, checkInDto({ qrCode: 'qr-token' }), manager)).rejects.toThrow('This QR was already used.');
  });

  it('unpaid and too-early bookings are refused', async () => {
    const unpaid = setup({ booking: makeBooking({ status: 'pending_payment', paymentStatus: 'pending' }) });
    await expect(unpaid.actions.checkIn(PROP, BK, checkInDto(), manager)).rejects.toThrow(/not paid yet/);
    const early = setup({ booking: makeBooking({ checkInAt: new Date(Date.now() + 2 * HOUR), checkOutAt: new Date(Date.now() + 5 * HOUR) }) });
    await expect(early.actions.checkIn(PROP, BK, checkInDto(), manager)).rejects.toThrow(/Check-in opens at/);
  });
});

describe('property scoping', () => {
  it('a booking of another property is 404 for every action and the detail', async () => {
    const { actions, board, prisma } = setup();
    await expect(actions.checkIn(OTHER_PROP, BK, checkInDto(), manager)).rejects.toBeInstanceOf(NotFoundException);
    await expect(actions.cancel(OTHER_PROP, BK, 'Guest asked to cancel', manager)).rejects.toBeInstanceOf(NotFoundException);
    await expect(actions.addNote(OTHER_PROP, BK, { category: 'complaint', text: 'Noise at night' } as any, manager)).rejects.toBeInstanceOf(NotFoundException);
    await expect(board.bookingDetail(OTHER_PROP, BK, manager)).rejects.toThrow('Booking not found');
    for (const call of prisma.booking.findFirst.mock.calls) {
      expect(call[0].where.propertyId).toBe(OTHER_PROP);
    }
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  it('a walk-in for a room type of another property is 404', async () => {
    const { actions } = setup({ roomType: makeRoomType({ propertyId: OTHER_PROP }) });
    await expect(
      actions.createWalkIn(PROP, { roomTypeId: RT, hours: 3, guestName: 'Ravi', guestPhone: '9848012345', guestCount: 1, nationality: 'Indian', roomNumber: '1', payment: { method: 'cash' } } as any, manager),
    ).rejects.toThrow('Room type not found');
  });
});

describe('DeskActionsService.checkOut', () => {
  it('asks to confirm an early check-out with code early_checkout', async () => {
    const { actions } = setup({ booking: makeBooking({ status: 'checked_in' }) });
    try {
      await actions.checkOut(PROP, BK, {}, manager);
      throw new Error('expected a 409');
    } catch (err: any) {
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'early_checkout' });
      expect(err.getResponse().message).toMatch(/No refund is given for unused hours\.$/);
    }
    const ok = setup({ booking: makeBooking({ status: 'checked_in' }) });
    await ok.actions.checkOut(PROP, BK, { early: true }, manager);
    expect(ok.prisma.booking.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'completed', checkedOutByUserId: manager.id });
    expect(ok.prisma.bookingActivity.create.mock.calls[0][0].data.details).toMatch(/^Checked out early/);
  });
});

describe('walk-ins', () => {
  const dto = (o: Record<string, unknown> = {}): any => ({
    roomTypeId: RT,
    hours: 5,
    guestName: 'Kiran R',
    guestPhone: '+91 98480 12345',
    guestCount: 2,
    guestIdType: 'aadhaar',
    guestIdLast4: '1187',
    nationality: 'Indian',
    idSeen: true,
    roomNumber: '106',
    payment: { method: 'cash' },
    ...o,
  });

  it('a hotel not registered for GST charges no GST on a walk-in (its own sale)', async () => {
    const { actions, prisma } = setup({ booking: null, property: makeProperty({ gstRegistered: false }) });
    await actions.createWalkIn(PROP, dto(), manager);
    const data = prisma.booking.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ baseAmountPaise: 200000, gstAmountPaise: 0, totalAmountPaise: 200000, gstLiability: 'hotel', tcsPaise: 0 });
  });

  it('prices on the server (capped per-hour + GST), checks in, posts balanced hotel_collected legs', async () => {
    const { actions, prisma } = setup({ booking: null });
    const out: any = await actions.createWalkIn(PROP, dto(), manager);
    const data = prisma.booking.create.mock.calls[0][0].data;
    // 5 h × ₹400 = ₹2,000; day price ₹2,600 ≤ ₹7,500 → GST 5 %
    expect(data).toMatchObject({
      source: 'walk_in',
      guestId: null,
      createdByUserId: manager.id,
      status: 'checked_in',
      paymentStatus: 'success',
      baseAmountPaise: 200000,
      gstAmountPaise: 10000,
      totalAmountPaise: 210000,
      platformFeePaise: 0,
      guestPhone: '9848012345',
      roomNumber: '106',
      guestIdLast4Encrypted: 'enc:1187',
      isFlagged: false,
    });
    expect(data.checkInAt.getSeconds()).toBe(0);
    expect(data.blockedUntil.getTime() - data.checkOutAt.getTime()).toBe(30 * MIN);
    expect(data.checkOutAt.getTime() - data.checkInAt.getTime()).toBe(5 * HOUR);
    expect(prisma.deskPayment.create.mock.calls[0][0].data).toMatchObject({ method: 'cash', amountPaise: 210000, takenByName: 'Suresh M' });
    const legs = legsOf(prisma);
    expect(legs.map((l) => l.slice(0, 3))).toEqual([
      ['hotel_collected', 'debit', 210000],
      ['owner_payable', 'credit', 210000],
      // settled at once: the hotel already holds the money
      ['owner_payable', 'debit', 210000],
      ['hotel_collected', 'credit', 210000],
    ]);
    expect(balanced(legs)).toBe(true);
    expect(out.guestIdMasked).toBe('••1187');
    const history = prisma.bookingActivity.create.mock.calls[0][0].data.details;
    expect(history).toContain('ID recorded: Aadhaar');
    expect(history).not.toMatch(/1187/);
    expect(prisma.anomaly.create).not.toHaveBeenCalled();
  });

  it('prices a walk-in with today\'s festival price and keeps it on the booking', async () => {
    const ctx = setup({ booking: null });
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    (ctx.state as any).priceRules = [
      {
        id: 'rule-1', name: 'Diwali', roomTypeId: null, mode: 'percent', percent: 25,
        hourlyRatePaise: null, fulldayRatePaise: null, isActive: true,
        startsOn: new Date(`${today}T00:00:00Z`), endsOn: new Date(`${today}T00:00:00Z`),
      },
    ];
    await ctx.actions.createWalkIn(PROP, dto(), manager);
    const data = ctx.prisma.booking.create.mock.calls[0][0].data;
    // 5 h × ₹500 (₹400 + 25%) = ₹2,500; festival day price ₹3,250 ≤ ₹7,500 → GST 5 %
    expect(data).toMatchObject({ baseAmountPaise: 250000, gstAmountPaise: 12500, totalAmountPaise: 262500 });
    expect(data.pricingSnapshot).toMatchObject({
      hourlyRatePaise: 50000,
      fulldayRatePaise: 325000,
      priceRule: { id: 'rule-1', name: 'Diwali' },
    });
  });

  it('nets a walk-in commission from the owner when the rate is above 0', async () => {
    const { actions, prisma } = setup({ booking: null, settings: { walkInCommissionPct: 10 } });
    await actions.createWalkIn(PROP, dto(), manager);
    const legs = legsOf(prisma);
    expect(legs).toContainEqual(['owner_payable', 'debit', 20000, 'walk_in_commission']);
    expect(legs).toContainEqual(['platform_commission', 'credit', 20000, 'walk_in_commission']);
    expect(balanced(legs)).toBe(true);
  });

  it('flags a walk-in when the same phone booked this property in the app in the last 24 h', async () => {
    const { actions, prisma, events } = setup({ booking: null });
    prisma.$queryRaw.mockResolvedValue([{ booking_ref: 'PPH-B-APP1' }]);
    await actions.createWalkIn(PROP, dto(), manager);
    expect(prisma.booking.create.mock.calls[0][0].data).toMatchObject({ isFlagged: true, flagType: 'walk_in_after_app_booking' });
    expect(prisma.anomaly.create.mock.calls[0][0].data).toMatchObject({
      ruleId: 'walk_in_after_app_booking',
      entityType: 'booking',
      entityId: 'bk-new',
    });
    expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_FLAGGED, expect.objectContaining({ flagType: 'walk_in_after_app_booking' }));
    const values = prisma.$queryRaw.mock.calls[0].slice(1);
    expect(values).toContain('9848012345');
    expect(values).toContain(PROP);
  });

  it('refuses a stay below the hotel minimum and when the room type is full', async () => {
    const s1 = setup({ booking: null });
    await expect(s1.actions.createWalkIn(PROP, dto({ hours: 2 }), manager)).rejects.toThrow('Pick a stay of 3 to 168 hours.');
    const s2 = setup({ booking: null, roomType: makeRoomType({ count: 1 }) });
    s2.prisma.booking.findMany.mockResolvedValue([{ checkInAt: new Date(Date.now() - HOUR), blockedUntil: new Date(Date.now() + HOUR) }]);
    await expect(s2.actions.createWalkIn(PROP, dto(), manager)).rejects.toThrow(/No AC Room is free for the next 5 h/);
    expect(s2.prisma.booking.create).not.toHaveBeenCalled();
  });
});

describe('reinstate', () => {
  it('refuses when it would overbook', async () => {
    const now = Date.now();
    const { actions, prisma } = setup({
      booking: makeBooking({ status: 'no_show', checkInAt: new Date(now - HOUR), checkOutAt: new Date(now + 2 * HOUR), blockedUntil: new Date(now + 2.5 * HOUR) }),
      roomType: makeRoomType({ count: 1 }),
    });
    prisma.booking.findMany.mockResolvedValue([{ checkInAt: new Date(now - 30 * MIN), blockedUntil: new Date(now + 3 * HOUR) }]);
    await expect(actions.reinstate(PROP, BK, 'Guest has arrived now', manager)).rejects.toThrow(/Reinstating would overbook\.$/);
    expect(prisma.booking.findMany.mock.calls[0][0].where.id).toEqual({ not: BK });
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  it('reinstates when a room is free and records the reason', async () => {
    const now = Date.now();
    const { actions, prisma } = setup({
      booking: makeBooking({ status: 'no_show', checkInAt: new Date(now - HOUR), checkOutAt: new Date(now + 2 * HOUR), blockedUntil: new Date(now + 2.5 * HOUR) }),
    });
    await actions.reinstate(PROP, BK, 'Guest has arrived now', manager);
    expect(prisma.booking.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'confirmed', noShowAt: null });
    expect(prisma.bookingActivity.create.mock.calls[0][0].data).toMatchObject({ action: 'reinstated', details: 'Reinstated · Guest has arrived now' });
  });

  it('needs a reason of 5+ characters', async () => {
    const { actions } = setup({ booking: makeBooking({ status: 'no_show' }) });
    await expect(actions.reinstate(PROP, BK, 'ok', manager)).rejects.toThrow('Add a short reason (at least 5 characters).');
  });
});

describe('desk extension', () => {
  it('charges new capped price − already charged, at the booking’s GST rate', async () => {
    const { actions, prisma, state } = setup({ booking: makeBooking({ status: 'checked_in' }) });
    const oldCheckOut = state.booking.checkOutAt.getTime();
    const out: any = await actions.extend(PROP, BK, { hours: 2, payment: { method: 'hotel_upi', reference: 'UPI99' } } as any, manager);
    // 5 h × ₹400 = ₹2,000 − ₹1,200 charged = ₹800; GST 5 % = ₹40
    expect(out.quote).toMatchObject({ amountPaise: 80000, gstPaise: 4000, totalPaise: 84000 });
    expect(out.extension).toMatchObject({ amountPaise: 80000, gstPaise: 4000, actor: 'desk' });
    expect(out.deskPayment).toMatchObject({ amountPaise: 84000 });
    expect(prisma.bookingExtension.create.mock.calls[0][0].data).toMatchObject({ actor: 'desk', hoursAdded: 2, amountPaise: 80000, gstPaise: 4000 });
    expect(prisma.deskPayment.create.mock.calls[0][0].data).toMatchObject({ method: 'hotel_upi', amountPaise: 84000, extensionId: 'ext-12345678', reference: 'UPI99' });
    expect(legsOf(prisma).map((l) => l.slice(0, 3))).toEqual([
      ['hotel_collected', 'debit', 84000],
      ['owner_payable', 'credit', 84000],
      ['owner_payable', 'debit', 84000],
      ['hotel_collected', 'credit', 84000],
    ]);
    const upd = prisma.booking.updateMany.mock.calls[0][0].data;
    expect(upd.durationHours).toBe(5);
    expect(upd.checkOutAt.getTime()).toBe(oldCheckOut + 2 * HOUR);
    // desk money never folds into the booking's base (payouts read it)
    expect(upd.baseAmountPaise).toBeUndefined();
  });

  it('applies the full-day cap', async () => {
    const { actions } = setup({ booking: makeBooking({ status: 'checked_in', durationHours: 6, baseAmountPaise: 240000 }) });
    const q: any = await actions.extendQuote(PROP, BK, 2);
    // 8 h × ₹400 = ₹3,200 capped at ₹2,600 → ₹200 more
    expect(q).toMatchObject({ amountPaise: 20000, capApplied: true, available: true });
  });

  it('needs a payment method when it costs money, and capacity for the added hours', async () => {
    const s1 = setup({ booking: makeBooking({ status: 'checked_in' }) });
    await expect(s1.actions.extend(PROP, BK, { hours: 1 } as any, manager)).rejects.toThrow(/Pick how the guest paid/);
    const s2 = setup({ booking: makeBooking({ status: 'checked_in' }), roomType: makeRoomType({ count: 1 }) });
    const b = makeBooking();
    s2.prisma.booking.findMany.mockResolvedValue([{ checkInAt: new Date(b.checkOutAt.getTime() + 10 * MIN), blockedUntil: new Date(b.checkOutAt.getTime() + 4 * HOUR) }]);
    await expect(s2.actions.extend(PROP, BK, { hours: 2, payment: { method: 'cash' } } as any, manager)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('cancel', () => {
  const owner = { id: 'user-owner', globalRole: GlobalRole.USER };
  const staff = { id: 'user-staff', globalRole: GlobalRole.USER };
  const future = () => makeBooking({ checkInAt: new Date(Date.now() + 2 * HOUR), checkOutAt: new Date(Date.now() + 5 * HOUR) });

  it('a manager cancels a paid app booking before check-in: full refund, refund legs, owner notified', async () => {
    const { actions, prisma, events } = setup({ booking: future() });
    await actions.cancel(PROP, BK, 'Room AC broken, guest moved', manager);
    expect(prisma.booking.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'cancelled', refundAmountPaise: 126000, paymentStatus: 'refunded' });
    expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_CANCELLED, expect.objectContaining({ refundAmountPaise: 126000 }));
    expect(events.emit).toHaveBeenCalledWith(
      DOMAIN_EVENTS.BOOKING_REFUNDED,
      expect.objectContaining({ amountPaise: 126000, refundedBy: 'Suresh M (manager)', notifyGuest: false }),
    );
    const legs = legsOf(prisma);
    expect(legs).toEqual(
      expect.arrayContaining([
        ['guest_clearing', 'credit', 126000, 'refund_due'],
        ['owner_payable', 'debit', 102000, 'refund_due'],
        ['platform_commission', 'debit', 18000, 'refund_due'],
        ['gst_payable', 'debit', 6000, 'refund_due'],
      ]),
    );
    expect(balanced(legs)).toBe(true);
  });

  it('staff can never cancel; a manager can’t after the check-in time; the owner can', async () => {
    const s1 = setup({ booking: future() });
    await expect(s1.actions.cancel(PROP, BK, 'Guest asked to cancel', staff)).rejects.toBeInstanceOf(ForbiddenException);
    const s2 = setup(); // check-in was 5 min ago
    await expect(s2.actions.cancel(PROP, BK, 'Guest asked to cancel', manager)).rejects.toThrow(/before its check-in time/);
    expect(s2.prisma.booking.updateMany).not.toHaveBeenCalled();
    const s3 = setup();
    await s3.actions.cancel(PROP, BK, 'Guest asked to cancel', owner);
    expect(s3.prisma.booking.updateMany).toHaveBeenCalled();
  });

  it('a walk-in cancel reverses what is left of its ledger and records the cash handed back', async () => {
    const { actions, prisma, events } = setup({ booking: makeBooking({ source: 'walk_in', status: 'checked_in', guestId: null, createdAt: new Date(Date.now() - 5 * MIN) }) });
    prisma.deskPayment.findMany.mockResolvedValue([{ method: 'cash', amountPaise: 210000 }]);
    prisma.ledgerEntry.findMany.mockResolvedValue([
      { account: 'hotel_collected', direction: 'debit', amountPaise: 210000 },
      { account: 'owner_payable', direction: 'credit', amountPaise: 210000 },
      { account: 'owner_payable', direction: 'debit', amountPaise: 210000 },
      { account: 'hotel_collected', direction: 'credit', amountPaise: 210000 },
      { account: 'owner_payable', direction: 'debit', amountPaise: 21000 },
      { account: 'platform_commission', direction: 'credit', amountPaise: 21000 },
    ]);
    await actions.cancel(PROP, BK, 'Guest changed plans', manager);
    expect(legsOf(prisma).map((l) => l.slice(0, 3))).toEqual([
      ['owner_payable', 'credit', 21000],
      ['platform_commission', 'debit', 21000],
    ]);
    expect(prisma.deskPayment.create.mock.calls[0][0].data).toMatchObject({ method: 'cash', amountPaise: -210000 });
    expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_REFUNDED, expect.objectContaining({ amountPaise: 210000, guestUserId: null }));
  });

  it('a manager can’t cancel a walk-in made more than 15 minutes ago', async () => {
    const { actions } = setup({ booking: makeBooking({ source: 'walk_in', status: 'checked_in', guestId: null, createdAt: new Date(Date.now() - 20 * MIN) }) });
    await expect(actions.cancel(PROP, BK, 'Guest changed plans', manager)).rejects.toThrow(/within 15 minutes/);
  });
});

describe('collect the amount due', () => {
  it('takes the uncollected admin extension at the desk: desk payment, settled ledger, no longer due', async () => {
    const { actions, prisma } = setup({ booking: makeBooking({ status: 'checked_in' }) });
    prisma.bookingExtension.findMany.mockResolvedValueOnce([{ id: 'ext-admin-1', bookingId: BK, amountPaise: 40000, gstPaise: 2000, platformFeePaise: 0 }]);
    const out: any = await actions.collect(PROP, BK, { method: 'cash' } as any, manager);
    expect(out.collectedPaise).toBe(42000);
    expect(prisma.deskPayment.create.mock.calls[0][0].data).toMatchObject({ extensionId: 'ext-admin-1', method: 'cash', amountPaise: 42000 });
    expect(balanced(legsOf(prisma))).toBe(true);
    expect(prisma.bookingActivity.create.mock.calls[0][0].data).toMatchObject({ action: 'collected' });
    expect(out.booking.amountDuePaise).toBe(0);
  });

  it('409 when nothing is due or the booking is not in house / completed', async () => {
    const s1 = setup({ booking: makeBooking({ status: 'checked_in' }) });
    await expect(s1.actions.collect(PROP, BK, { method: 'cash' } as any, manager)).rejects.toThrow('Nothing is due on this booking.');
    const s2 = setup({ booking: makeBooking({ status: 'cancelled' }) });
    await expect(s2.actions.collect(PROP, BK, { method: 'cash' } as any, manager)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('desk booking views (M2 revenue hiding, L8 field list, L11 flags)', () => {
  const owner = { id: 'user-owner', globalRole: GlobalRole.USER };
  const flagged = () =>
    makeBooking({
      isFlagged: true,
      flagType: 'walk_in_after_app_booking',
      flagNotes: 'Same phone booked in the app',
      pricingSnapshot: { commissionPct: 15 },
      createdByUserId: 'u1',
      checkedInByUserId: 'u2',
      guestIdLast4Encrypted: 'enc:3310',
    });

  it('a manager without managersSeeRevenue gets money fields null, no snapshot and no flag details', async () => {
    const { board } = setup({ booking: flagged() });
    const v: any = await board.bookingDetail(PROP, BK, manager);
    expect(v).toMatchObject({
      baseAmountPaise: null,
      totalAmountPaise: null,
      platformFeePaise: null,
      refundAmountPaise: null,
      gstAmountPaise: null,
      isFlagged: false,
      flagType: null,
      flagNotes: null,
      amountDuePaise: 0,
      paymentMethod: 'online',
      guestIdMasked: '••3310',
    });
    expect(v).not.toHaveProperty('pricingSnapshot');
    expect(v.flags).toEqual({ isFlagged: false, flagType: null, flagNotes: null });
    for (const k of ['qrCode', 'guestIdLast4Encrypted', 'guestId', 'ownerId', 'createdByUserId', 'checkedInByUserId', 'checkedOutByUserId', 'paymentRef']) {
      expect(v).not.toHaveProperty(k);
    }
  });

  it('the owner sees money, the snapshot and the misuse flag', async () => {
    const { board } = setup({ booking: flagged() });
    const v: any = await board.bookingDetail(PROP, BK, owner);
    expect(v).toMatchObject({ totalAmountPaise: 126000, isFlagged: true, flagType: 'walk_in_after_app_booking' });
    expect(v.pricingSnapshot).toEqual({ commissionPct: 15 });
  });

  it('managersSeeRevenue lets managers see money but still not misuse flags', async () => {
    const { board } = setup({ booking: flagged(), property: makeProperty({ managersSeeRevenue: true }) });
    const v: any = await board.bookingDetail(PROP, BK, manager);
    expect(v.totalAmountPaise).toBe(126000);
    expect(v.flagNotes).toBeNull();
  });

  it('shows admin extensions not collected yet as amountDuePaise and offers collect', async () => {
    const { board, prisma } = setup({ booking: makeBooking({ status: 'checked_in' }) });
    prisma.bookingExtension.findMany.mockResolvedValue([{ id: 'ext-a', bookingId: BK, amountPaise: 40000, gstPaise: 2000, platformFeePaise: 6000 }]);
    const v: any = await board.bookingDetail(PROP, BK, manager);
    expect(v.amountDuePaise).toBe(42000);
    expect(v.allowedActions).toContain('collect');
  });

  it('desk today carries requireGuestId, minBookingHours and maxStayHours; flagged attention only for owners', async () => {
    const { board, prisma } = setup();
    prisma.booking.findMany.mockImplementation(async (args: any) => (args.where?.isFlagged ? [flagged()] : []));
    const m: any = await board.today(PROP, manager);
    expect(m).toMatchObject({ requireGuestId: true, minBookingHours: 3, maxStayHours: 168 });
    expect(m.attention.find((a: any) => a.kind === 'flagged')).toBeUndefined();
    const o: any = await board.today(PROP, owner);
    expect(o.attention.find((a: any) => a.kind === 'flagged')).toMatchObject({ text: 'Same phone booked in the app' });
  });

  it('timeline room types carry outOfOrderReason', async () => {
    const { board } = setup({ roomType: makeRoomType({ outOfOrderCount: 1, outOfOrderReason: 'AC repair' }) });
    const t: any = await board.timeline(PROP, '2026-12-24');
    expect(t.roomTypes[0]).toMatchObject({ outOfOrder: 1, outOfOrderReason: 'AC repair' });
  });
});

describe('day close', () => {
  it('409 when the day is already closed', async () => {
    const { board, prisma } = setup();
    prisma.dayClose.findUnique.mockResolvedValue({ id: 'dc-0', closedByName: 'Anil P' });
    await expect(board.closeDay(PROP, undefined, manager)).rejects.toThrow('This day is already closed.');
    expect(prisma.dayClose.create).not.toHaveBeenCalled();
  });

  it('409 when another desk closed it at the same moment (unique index)', async () => {
    const { board, prisma } = setup();
    prisma.dayClose.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(board.closeDay(PROP, undefined, manager)).rejects.toBeInstanceOf(ConflictException);
  });

  it('hides app revenue from a manager unless the owner allows it', async () => {
    const { board } = setup();
    const out: any = await board.dayClosePreview(PROP, '2026-12-24', manager);
    expect(out.totals.appRevenuePaise).toBeNull();
    const allowed = setup({ property: makeProperty({ managersSeeRevenue: true }) });
    const out2: any = await allowed.board.dayClosePreview(PROP, '2026-12-24', manager);
    expect(out2.totals.appRevenuePaise).toBe(0);
  });

  it('refuses a future day and anything before yesterday (L12)', async () => {
    const { board, prisma } = setup();
    await expect(board.closeDay(PROP, '2999-01-01', manager)).rejects.toBeInstanceOf(BadRequestException);
    await expect(board.closeDay(PROP, '2020-01-01', manager)).rejects.toThrow('You can close only today or yesterday.');
    expect(prisma.dayClose.create).not.toHaveBeenCalled();
  });
});

describe('scan', () => {
  it('a QR of another property gets a plain 409 without naming it', async () => {
    const { board } = setup({ booking: makeBooking({ propertyId: OTHER_PROP }) });
    await expect(board.scan(PROP, 'qr-token', manager)).rejects.toThrow('This QR belongs to a different property. Ask the guest to check their booking.');
  });
});

describe('out of order (CTO review: peak over every future booking)', () => {
  it('refuses when a booking days ahead would not fit, and looks far beyond 3 hours', async () => {
    const { actions, prisma } = setup({ roomType: makeRoomType({ count: 2 }) });
    const inFiveDays = Date.now() + 5 * 24 * HOUR;
    prisma.booking.findMany.mockResolvedValue([
      { checkInAt: new Date(inFiveDays), checkOutAt: new Date(inFiveDays + 3 * HOUR), blockedUntil: new Date(inFiveDays + 3.5 * HOUR), status: 'confirmed' },
      { checkInAt: new Date(inFiveDays), checkOutAt: new Date(inFiveDays + 3 * HOUR), blockedUntil: new Date(inFiveDays + 3.5 * HOUR), status: 'confirmed' },
    ]);
    await expect(actions.setOutOfOrder(PROP, RT, { count: 1, reason: 'AC repair' } as any, manager)).rejects.toThrow(/up to 2 are booked at the same time from now on/);
    const where = prisma.booking.findMany.mock.calls[0][0].where;
    expect(where.checkInAt.lt.getTime() - Date.now()).toBeGreaterThan(300 * 24 * HOUR);
  });
});

describe('pause is owner-only (guard metadata)', () => {
  it('a manager is forbidden on pause, allowed on out-of-order', async () => {
    const reflector = new Reflector();
    expect(reflector.get(PROPERTY_ROLES_KEY, DeskRoomsController.prototype.pause)).toEqual([PropertyRole.OWNER]);
    // PropertyAccessService.authorize: a manager passes only where MANAGER is listed.
    const access: any = {
      authorize: jest.fn(async (_u: unknown, _p: string, _perm: unknown, _app: boolean, roles: string[]) => {
        if (!roles.includes(PropertyRole.MANAGER)) throw new ForbiddenException('Insufficient hotel permission');
      }),
    };
    const guard = new PropertyRoleGuard(reflector, access);
    const ctx = (handler: unknown): ExecutionContext =>
      ({
        getHandler: () => handler,
        getClass: () => DeskRoomsController,
        switchToHttp: () => ({ getRequest: () => ({ user: manager, params: { propertyId: PROP }, query: {}, body: {} }) }),
      }) as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx(DeskRoomsController.prototype.pause))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx(DeskRoomsController.prototype.outOfOrder))).resolves.toBe(true);
  });
});
