import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  Booking,
  BookingPolicy,
  BookingStatus,
  BookingType,
  GlobalRole,
  PaymentStatus,
  Property,
  PropertyStatus,
  RoomType,
  RoomTypeCategory,
} from '@prisma/client';
import { DOMAIN_EVENTS } from '../../../common/events/domain-events';
import {
  BookingConflictError,
  BookingsRepository,
  RoomTypeNotOnSaleError,
  SlotUnavailableError,
  TransactionBusyError,
} from '../bookings.repository';
import { hashGuestAccessToken } from '../booking-owner';
import { BookingsService, calculateBookingRefund, lengthBucket } from '../bookings.service';
import { PricingService } from '../pricing/pricing.service';

const now = new Date('2026-06-11T12:00:00.000Z');

function buildProperty(overrides: Partial<Property> = {}): Property {
  return {
    id: 'prop-1',
    name: 'Sunrise Hotel',
    ownerId: 'owner-1',
    createdAt: now,
    updatedAt: now,
    status: PropertyStatus.approved,
    draftStep: null,
    draftData: null,
    submissionRef: 'PPH-2026-00001',
    submittedAt: now,
    revisionCount: 0,
    revisionNotes: null,
    propertyType: null,
    bookingPolicy: BookingPolicy.both,
    category: null,
    description: null,
    ownerFirstName: null,
    ownerMiddleName: null,
    ownerLastName: null,
    addressLine1: null,
    addressLine2: null,
    city: null,
    state: null,
    pincode: null,
    landmark: null,
    specialNote: null,
    latitude: null,
    longitude: null,
    amenities: [],
    houseRules: null,
    minBookingHours: 3,
    defaultCheckinTime: null,
    defaultCheckoutTime: null,
    seatingCapacity: null,
    cleaningBufferMinutes: 30,
    checkinFrom: '06:00',
    checkinTo: '22:00',
    nightDesk: false,
    deletionRequestedAt: null,
    deletionScheduledFor: null,
    deletionTrack: null,
    isActive: true,
    ...overrides,
  } as Property;
}

function buildRoomType(overrides: Partial<RoomType> = {}): RoomType {
  return {
    id: 'room-1',
    propertyId: 'prop-1',
    type: RoomTypeCategory.ac,
    count: 2,
    hourlyRatePaise: 80000,
    fulldayRatePaise: 500000,
    maxOccupancy: 4,
    outOfOrderCount: 0,
    isPaused: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as RoomType;
}

function buildBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: 'booking-1',
    bookingRef: 'PPH-B-00001',
    propertyId: 'prop-1',
    roomTypeId: 'room-1',
    ownerId: 'owner-1',
    guestId: 'guest-1',
    bookingType: BookingType.hourly,
    checkInAt: new Date('2026-06-11T15:00:00.000Z'),
    checkOutAt: new Date('2026-06-11T18:00:00.000Z'),
    blockedUntil: new Date('2026-06-11T18:30:00.000Z'),
    durationHours: 3,
    guestCount: 2,
    baseAmountPaise: 240000,
    gstAmountPaise: 12000,
    platformFeePaise: 36000,
    totalAmountPaise: 252000,
    status: BookingStatus.pending_payment,
    paymentStatus: PaymentStatus.pending,
    paymentRef: null,
    qrCode: null,
    checkedInAt: null,
    checkedOutAt: null,
    cancelledAt: null,
    cancelledBy: null,
    cancelReason: null,
    refundAmountPaise: null,
    noShowAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Booking;
}

describe(BookingsService.name, () => {
  const repo = {
    findProperty: jest.fn(),
    findRoomType: jest.fn(),
    findById: jest.fn(),
    generateBookingRef: jest.fn(),
    createWithOverlapCheck: jest.fn(),
    update: jest.fn(),
    updateIfStatus: jest.fn(),
    findManyByGuest: jest.fn(),
    findPendingPaymentTimedOut: jest.fn(),
    findCheckedInPastCheckout: jest.fn(),
    findConfirmedPastNoShowGrace: jest.fn(),
    findForAnalytics: jest.fn(),
  };
  const events = {
    emit: jest.fn(),
    on: jest.fn(),
  };
  const ledger = { post: jest.fn() };
  // PlatformSettings as stored (Decimals read through Number()). The real
  // PricingService runs on top, so these tests exercise the actual rules.
  const settings = {
    id: 'singleton',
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
  };
  const prisma = {
    platformSettings: { upsert: jest.fn() },
    booking: { findMany: jest.fn() },
    userPropertyRole: { findFirst: jest.fn() },
    roomType: { findMany: jest.fn(async () => [] as unknown[]) },
    priceRule: { findMany: jest.fn(async () => [] as unknown[]) },
  };
  // Legacy check-in/out callers (M11: the desk checks guests in, not the guest).
  const OWNER_DESK = { id: 'owner-1', globalRole: GlobalRole.USER };
  const MANAGER_DESK = { id: 'manager-1', globalRole: GlobalRole.USER };
  const ADMIN = { id: 'admin-1', globalRole: GlobalRole.ADMIN };
  const GUEST = { id: 'guest-1', globalRole: GlobalRole.USER };
  const STRANGER = { id: 'other-user', globalRole: GlobalRole.USER };

  let service: BookingsService;

  const access = { authorize: jest.fn() };
  beforeEach(() => {
    access.authorize.mockReset().mockResolvedValue(undefined);
    jest.clearAllMocks();
    prisma.platformSettings.upsert.mockResolvedValue(settings);
    prisma.booking.findMany.mockResolvedValue([]);
    // Hotel permission model: only the property's owner and manager hold
    // check_in_out / view_bookings here; guests and strangers do not.
    access.authorize.mockImplementation(async (u: { id: string }) => {
      if (u.id !== OWNER_DESK.id && u.id !== MANAGER_DESK.id) throw new ForbiddenException('Insufficient hotel permission');
    });
    const pricing = new PricingService(prisma as never);
    service = new BookingsService(
      access as never,
      repo as unknown as BookingsRepository,
      events as never,
      pricing,
      prisma as never,
      ledger as never,
    );
  });

  describe('getAvailability', () => {
    beforeEach(() => repo.findProperty.mockResolvedValue(buildProperty()));

    it('throws NotFoundException for unknown room type', async () => {
      repo.findRoomType.mockResolvedValue(null);
      await expect(service.getAvailability('prop-1', 'room-1', '2026-06-15')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws NotFoundException when room type belongs to a different property', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType({ propertyId: 'other-prop' }));
      await expect(service.getAvailability('prop-1', 'room-1', '2026-06-15')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns free-room counts per IST hour, never the booked intervals (L9)', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType({ outOfOrderCount: 1 }));
      prisma.booking.findMany.mockResolvedValueOnce([
        {
          checkInAt: new Date('2026-06-15T10:00:00.000Z'),
          checkOutAt: new Date('2026-06-15T13:00:00.000Z'),
          blockedUntil: new Date('2026-06-15T13:30:00.000Z'),
          status: 'confirmed',
        },
      ]);

      const result = await service.getAvailability('prop-1', 'room-1', '2026-06-15');

      expect(result).toMatchObject({ roomTypeId: 'room-1', date: '2026-06-15', totalRooms: 2, sellableRooms: 1 });
      expect(result).not.toHaveProperty('bookedIntervals');
      // IST day 2026-06-15 = [2026-06-14T18:30Z, 2026-06-15T18:30Z): 24 hours.
      expect(result.hours).toHaveLength(24);
      expect(result.hours[0]).toEqual({ at: '2026-06-14T18:30:00.000Z', free: 1 });
      // 16:00–17:00 IST (10:30–11:30Z) is inside the stay; 21:00 IST (15:30Z) is free again.
      expect(result.hours.find((h) => h.at === '2026-06-15T10:30:00.000Z')).toEqual({ at: '2026-06-15T10:30:00.000Z', free: 0 });
      expect(result.hours.find((h) => h.at === '2026-06-15T15:30:00.000Z')).toEqual({ at: '2026-06-15T15:30:00.000Z', free: 1 });
    });

    it('404 for a property that is not approved and live', async () => {
      repo.findProperty.mockResolvedValueOnce(buildProperty({ status: 'pending_review' }));
      await expect(service.getAvailability('prop-1', 'room-1', '2026-06-15')).rejects.toThrow(NotFoundException);
    });

    it('rejects a date that is not YYYY-MM-DD', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType());
      await expect(service.getAvailability('prop-1', 'room-1', '2026-06-15T00:00:00Z')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('createBooking', () => {
    const baseDto = {
      propertyId: 'prop-1',
      roomTypeId: 'room-1',
      bookingType: BookingType.hourly,
      checkInAt: '2026-06-15T10:00:00.000Z',
      durationHours: 3,
      guestCount: 2,
    };

    beforeEach(() => {
      // Pin "now" so the baseDto checkInAt (2026-06-15) is a valid future
      // instant within the booking horizon regardless of the real clock.
      jest.useFakeTimers().setSystemTime(now);
      repo.findProperty.mockResolvedValue(buildProperty());
      repo.findRoomType.mockResolvedValue(buildRoomType());
      repo.generateBookingRef.mockResolvedValue('PPH-B-00001');
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('throws NotFoundException if property is missing or not approved', async () => {
      repo.findProperty.mockResolvedValue(null);
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(NotFoundException);

      repo.findProperty.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if room type is missing or belongs to another property', async () => {
      repo.findRoomType.mockResolvedValue(null);
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(NotFoundException);

      repo.findRoomType.mockResolvedValue(buildRoomType({ propertyId: 'other-prop' }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(NotFoundException);
    });

    it('throws 400 if bookingType is not allowed by the property booking policy', async () => {
      repo.findProperty.mockResolvedValue(buildProperty({ bookingPolicy: BookingPolicy.fullday }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(BadRequestException);
    });

    it('throws 400 if the property has no booking policy configured', async () => {
      repo.findProperty.mockResolvedValue(buildProperty({ bookingPolicy: null }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(BadRequestException);
    });

    it('throws 400 if durationHours is below the property minimum', async () => {
      await expect(
        service.createBooking('guest-1', { ...baseDto, durationHours: 1 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws 400 if checkInAt is in the past (beyond the small grace)', async () => {
      await expect(
        service.createBooking('guest-1', { ...baseDto, checkInAt: '2026-06-10T12:00:00.000Z' }),
      ).rejects.toThrow(BadRequestException);
      expect(repo.createWithOverlapCheck).not.toHaveBeenCalled();
    });

    it('throws 400 if checkInAt is beyond the 90-day booking horizon', async () => {
      await expect(
        service.createBooking('guest-1', { ...baseDto, checkInAt: '2026-10-01T00:00:00.000Z' }),
      ).rejects.toThrow(BadRequestException);
      expect(repo.createWithOverlapCheck).not.toHaveBeenCalled();
    });

    it('defaults durationHours to the property minimum (or 3) when omitted', async () => {
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking({ durationHours: 3 }));
      await service.createBooking('guest-1', { ...baseDto, durationHours: undefined });

      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({ durationHours: 3 }),
        'room-1',
        expect.any(Date),
        expect.any(Date),
      );
    });

    it('accepts a 1-hour stay when the hotel picked a 1-hour minimum', async () => {
      repo.findProperty.mockResolvedValue(buildProperty({ minBookingHours: 1 }));
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking({ durationHours: 1 }));
      await service.createBooking('guest-1', { ...baseDto, durationHours: 1 });
      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({ durationHours: 1, baseAmountPaise: 80000 }),
        'room-1',
        expect.any(Date),
        expect.any(Date),
      );
    });

    it('never lets the hotel minimum go below the platform floor', async () => {
      prisma.platformSettings.upsert.mockResolvedValue({ ...settings, minBookingHours: 2 });
      repo.findProperty.mockResolvedValue(buildProperty({ minBookingHours: 1 }));
      await expect(service.createBooking('guest-1', { ...baseDto, durationHours: 1 })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects a check-in that is not on the hour or half hour', async () => {
      await expect(
        service.createBooking('guest-1', { ...baseDto, checkInAt: '2026-06-15T10:15:00.000Z' }),
      ).rejects.toThrow(BadRequestException);
      expect(repo.createWithOverlapCheck).not.toHaveBeenCalled();
    });

    it('rejects a check-in outside the IST window unless the hotel has a night desk', async () => {
      // 17:00 UTC = 22:30 IST, after the default 22:00 cut-off.
      const late = { ...baseDto, checkInAt: '2026-06-15T17:00:00.000Z' };
      await expect(service.createBooking('guest-1', late)).rejects.toThrow(BadRequestException);

      repo.findProperty.mockResolvedValue(buildProperty({ nightDesk: true }));
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());
      await expect(service.createBooking('guest-1', late)).resolves.toBeDefined();
    });

    it('rejects stays longer than maxStayDays', async () => {
      await expect(service.createBooking('guest-1', { ...baseDto, durationHours: 169 })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('enforces the booking policy by stay length', async () => {
      repo.findProperty.mockResolvedValue(buildProperty({ bookingPolicy: BookingPolicy.hourly }));
      await expect(service.createBooking('guest-1', { ...baseDto, durationHours: 24 })).rejects.toThrow(
        BadRequestException,
      );

      repo.findProperty.mockResolvedValue(buildProperty({ bookingPolicy: BookingPolicy.fullday }));
      await expect(service.createBooking('guest-1', { ...baseDto, durationHours: 25 })).rejects.toThrow(
        BadRequestException,
      );

      repo.createWithOverlapCheck.mockResolvedValue(buildBooking({ bookingType: BookingType.fullday }));
      await expect(service.createBooking('guest-1', { ...baseDto, durationHours: 48 })).resolves.toBeDefined();
    });

    it('returns 409 without writing when the room type is paused', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType({ isPaused: true }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(ConflictException);
      expect(repo.createWithOverlapCheck).not.toHaveBeenCalled();
    });

    it('refuses up front when nothing of the type is on sale; otherwise the sellable count is re-read in the lock', async () => {
      repo.findRoomType.mockResolvedValueOnce(buildRoomType({ count: 1, outOfOrderCount: 1 }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(/can be booked right now/);
      repo.findRoomType.mockResolvedValue(buildRoomType({ count: 3, outOfOrderCount: 1 }));
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());
      await service.createBooking('guest-1', baseDto);
      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.anything(),
        'room-1',
        expect.any(Date),
        expect.any(Date),
      );
    });

    it('caps a long hourly stay at the full-day price', async () => {
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());
      await service.createBooking('guest-1', { ...baseDto, durationHours: 10 });
      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          baseAmountPaise: 500000, // min(10 × 80000, 500000)
          bookingType: BookingType.hourly,
          pricingSnapshot: expect.objectContaining({ capApplied: true, hours: 10 }),
        }),
        'room-1',
        expect.any(Date),
        expect.any(Date),
      );
    });

    it('prices a 26-hour stay as 1 day + 2 hours and labels it fullday', async () => {
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());
      await service.createBooking('guest-1', { ...baseDto, durationHours: 26 });
      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          baseAmountPaise: 500000 + 2 * 80000,
          bookingType: BookingType.fullday,
          durationHours: 26,
          fullDays: 1,
          extraHours: 2,
        }),
        'room-1',
        new Date('2026-06-15T10:00:00.000Z'),
        new Date('2026-06-16T12:30:00.000Z'),
      );
    });

    it('uses the high GST slab when the room day price is above the threshold', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType({ hourlyRatePaise: 200000, fulldayRatePaise: 1000000 }));
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());
      await service.createBooking('guest-1', baseDto);
      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({ baseAmountPaise: 600000, gstRatePct: 18, gstAmountPaise: 108000 }),
        'room-1',
        expect.any(Date),
        expect.any(Date),
      );
    });

    it('throws 400 if guestCount exceeds maxOccupancy', async () => {
      await expect(
        service.createBooking('guest-1', { ...baseDto, guestCount: 10 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws 400 if a full-day-only room is booked by the hour', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType({ hourlyRatePaise: null }));
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(BadRequestException);
    });

    it('throws 400 if the room type has no prices at all', async () => {
      repo.findRoomType.mockResolvedValue(buildRoomType({ hourlyRatePaise: null, fulldayRatePaise: null }));
      await expect(service.createBooking('guest-1', { ...baseDto, durationHours: 24 })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('calculates base/GST slab/commission/total, blockedUntil and the snapshot for an hourly booking', async () => {
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());

      await service.createBooking('guest-1', baseDto);

      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          baseAmountPaise: 240000, // 80000 * 3, under the ₹5,000 day cap
          gstRatePct: 5, // day price ₹5,000 ≤ ₹7,500 → 5 %
          gstAmountPaise: 12000,
          platformFeePaise: 36000, // 15% commission on base — deducted from owner payout, not added to guest total
          totalAmountPaise: 252000, // base + GST only (guest is not charged commission)
          bookingType: BookingType.hourly,
          durationHours: 3,
          fullDays: 0,
          extraHours: 3,
          checkOutAt: new Date('2026-06-15T13:00:00.000Z'),
          blockedUntil: new Date('2026-06-15T13:30:00.000Z'), // + 30-min cleaning buffer
          pricingSnapshot: expect.objectContaining({ model: 'capped_hourly_v1', gstBasis: 'room_day_price' }),
        }),
        'room-1',
        new Date('2026-06-15T10:00:00.000Z'),
        new Date('2026-06-15T13:30:00.000Z'),
      );
    });

    it('books 24 hours at the full-day price for a legacy fullday request without hours', async () => {
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking({ bookingType: BookingType.fullday }));

      await service.createBooking('guest-1', { ...baseDto, bookingType: BookingType.fullday, durationHours: undefined });

      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          baseAmountPaise: 500000,
          durationHours: 24,
          bookingType: BookingType.fullday,
        }),
        'room-1',
        new Date('2026-06-15T10:00:00.000Z'),
        new Date('2026-06-16T10:30:00.000Z'),
      );
    });

    it('derives the booking type from the hours when it is omitted', async () => {
      repo.createWithOverlapCheck.mockResolvedValue(buildBooking());
      await service.createBooking('guest-1', { ...baseDto, bookingType: undefined, durationHours: 48 });
      expect(repo.createWithOverlapCheck).toHaveBeenCalledWith(
        expect.objectContaining({ bookingType: BookingType.fullday, fullDays: 2, baseAmountPaise: 1000000 }),
        'room-1',
        expect.any(Date),
        expect.any(Date),
      );
    });

    it('returns 409 Conflict when the slot is already fully booked', async () => {
      repo.createWithOverlapCheck.mockRejectedValue(new SlotUnavailableError());
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(ConflictException);
    });

    it('returns the same 409 when the serializable transaction keeps conflicting', async () => {
      repo.createWithOverlapCheck.mockRejectedValue(new BookingConflictError());
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(
        'No rooms of this type are free at that time. Please pick another time.',
      );
    });

    it('maps a full room type (not on sale inside the lock) and a busy transaction to plain 409s', async () => {
      repo.createWithOverlapCheck.mockRejectedValue(new RoomTypeNotOnSaleError());
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(/can be booked right now/);
      repo.createWithOverlapCheck.mockRejectedValue(new TransactionBusyError());
      await expect(service.createBooking('guest-1', baseDto)).rejects.toThrow(/busy right now/);
    });

    it('emits booking.created on success', async () => {
      const booking = buildBooking();
      repo.createWithOverlapCheck.mockResolvedValue(booking);

      await service.createBooking('guest-1', baseDto);

      expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_CREATED, {
        bookingId: booking.id,
        bookingRef: booking.bookingRef,
        hotelId: booking.propertyId,
        ownerId: booking.ownerId,
        roomId: booking.roomTypeId,
        guestUserId: booking.guestId,
        bookingType: booking.bookingType,
        checkIn: booking.checkInAt.toISOString(),
        checkOut: booking.checkOutAt.toISOString(),
        amountPaise: booking.totalAmountPaise,
      });
    });
  });

  describe('getBooking', () => {
    it('throws NotFoundException if the booking does not exist', async () => {
      repo.findById.mockResolvedValue(null);
      await expect(
        service.getBooking('booking-1', { id: 'guest-1', globalRole: GlobalRole.USER }),
      ).rejects.toThrow(NotFoundException);
    });

    it('answers 404 (not 403) to callers without guest or hotel permissions', async () => {
      access.authorize.mockRejectedValueOnce(new ForbiddenException());
      repo.findById.mockResolvedValue(buildBooking());
      await expect(
        service.getBooking('booking-1', { id: 'stranger', globalRole: GlobalRole.USER }),
      ).rejects.toThrow(NotFoundException);
    });

    it('allows the guest, the owner and admins to view the booking', async () => {
      const booking = buildBooking();
      repo.findById.mockResolvedValue(booking);

      await expect(service.getBooking('booking-1', { id: 'guest-1', globalRole: GlobalRole.USER })).resolves.toEqual(
        booking,
      );
      await expect(service.getBooking('booking-1', { id: 'owner-1', globalRole: GlobalRole.USER })).resolves.toEqual(
        booking,
      );
      await expect(
        service.getBooking('booking-1', { id: 'admin-1', globalRole: GlobalRole.SUPER_ADMIN }),
      ).resolves.toEqual(booking);
    });
  });

  describe('checkIn', () => {
    const confirmedBooking = buildBooking({
      status: BookingStatus.confirmed,
      qrCode: 'valid-token',
      checkInAt: new Date('2026-06-11T15:00:00.000Z'),
    });

    it('throws NotFoundException if the booking does not exist', async () => {
      repo.findById.mockResolvedValue(null);
      await expect(service.checkIn('booking-1', { qrCode: 'x' }, OWNER_DESK)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if the caller has no role on the property and is not the guest', async () => {
      repo.findById.mockResolvedValue(confirmedBooking);
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, STRANGER)).rejects.toThrow(NotFoundException);
    });

    it('refuses guest self check-in with 403: check-in happens at the hotel desk', async () => {
      repo.findById.mockResolvedValue(confirmedBooking);
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, GUEST)).rejects.toThrow(ForbiddenException);
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, GUEST)).rejects.toThrow(/hotel desk/);
      expect(repo.updateIfStatus).not.toHaveBeenCalled();
    });

    it('lets a property manager or an admin check in (QR rules still apply)', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T14:50:00.000Z'));
      repo.findById.mockResolvedValue(confirmedBooking);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in, qrCode: null }));
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, MANAGER_DESK)).resolves.toMatchObject({ status: BookingStatus.checked_in });
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, ADMIN)).resolves.toMatchObject({ status: BookingStatus.checked_in });
      await expect(service.checkIn('booking-1', { qrCode: 'wrong' }, MANAGER_DESK)).rejects.toThrow(ConflictException);
      jest.useRealTimers();
    });

    it('throws ConflictException if the booking is not confirmed', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.pending_payment }));
      await expect(service.checkIn('booking-1', { qrCode: 'x' }, OWNER_DESK)).rejects.toThrow(ConflictException);
    });

    it('throws ConflictException if the QR code was already consumed', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.confirmed, qrCode: null }));
      await expect(service.checkIn('booking-1', { qrCode: 'x' }, OWNER_DESK)).rejects.toThrow(ConflictException);
    });

    it('throws ConflictException if the QR code does not match', async () => {
      repo.findById.mockResolvedValue(confirmedBooking);
      await expect(service.checkIn('booking-1', { qrCode: 'wrong' }, OWNER_DESK)).rejects.toThrow(ConflictException);
    });

    it('throws ConflictException if check-in is attempted before the early window', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T14:30:00.000Z')); // 30 min early (window is 15)
      repo.findById.mockResolvedValue(confirmedBooking);
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, OWNER_DESK)).rejects.toThrow(ConflictException);
      jest.useRealTimers();
    });

    it('throws ConflictException if the no-show grace period has elapsed', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T15:31:00.000Z')); // 31 min late (grace is 30)
      repo.findById.mockResolvedValue(confirmedBooking);
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, OWNER_DESK)).rejects.toThrow(ConflictException);
      jest.useRealTimers();
    });

    it('checks the guest in within the valid window and consumes the QR code', async () => {
      const checkInTime = new Date('2026-06-11T14:50:00.000Z'); // 10 min early, within 15-min window
      jest.useFakeTimers().setSystemTime(checkInTime);
      repo.findById.mockResolvedValue(confirmedBooking);
      const updated = buildBooking({ status: BookingStatus.checked_in, checkedInAt: checkInTime, qrCode: null });
      repo.updateIfStatus.mockResolvedValue(updated);

      const result = await service.checkIn('booking-1', { qrCode: 'valid-token' }, OWNER_DESK);

      expect(repo.updateIfStatus).toHaveBeenCalledWith('booking-1', [BookingStatus.confirmed], {
        status: BookingStatus.checked_in,
        checkedInAt: checkInTime,
        checkedInByUserId: OWNER_DESK.id,
        qrCode: null,
      });
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_CHECKED_IN,
        expect.objectContaining({ bookingId: 'booking-1', at: checkInTime.toISOString() }),
      );
      expect(result.status).toBe(BookingStatus.checked_in);
      jest.useRealTimers();
    });

    it('throws ConflictException if the booking was cancelled by the auto-checkout/no-show job between read and update (race)', async () => {
      const checkInTime = new Date('2026-06-11T14:50:00.000Z');
      jest.useFakeTimers().setSystemTime(checkInTime);
      repo.findById.mockResolvedValue(confirmedBooking);
      repo.updateIfStatus.mockResolvedValue(null);

      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, OWNER_DESK)).rejects.toThrow(ConflictException);
      jest.useRealTimers();
    });
  });

  describe('checkOut', () => {
    it('throws NotFoundException if the booking does not exist', async () => {
      repo.findById.mockResolvedValue(null);
      await expect(service.checkOut('booking-1', OWNER_DESK)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if the caller has no role on the property and is not the guest', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in }));
      await expect(service.checkOut('booking-1', STRANGER)).rejects.toThrow(NotFoundException);
    });

    it('refuses guest self check-out with 403', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in }));
      await expect(service.checkOut('booking-1', GUEST)).rejects.toThrow(ForbiddenException);
      expect(repo.updateIfStatus).not.toHaveBeenCalled();
    });

    it('throws ConflictException if the booking was never checked in', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.confirmed }));
      await expect(service.checkOut('booking-1', OWNER_DESK)).rejects.toThrow(ConflictException);
    });

    it('marks a checked-in booking completed and emits booking.checked_out', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in }));
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.completed }));

      const result = await service.checkOut('booking-1', OWNER_DESK);

      expect(repo.updateIfStatus).toHaveBeenCalledWith('booking-1', [BookingStatus.checked_in], {
        status: BookingStatus.completed,
        checkedOutAt: expect.any(Date),
        checkedOutByUserId: OWNER_DESK.id,
        blockedUntil: expect.any(Date),
      });
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_CHECKED_OUT,
        expect.objectContaining({ bookingId: 'booking-1' }),
      );
      expect(result.status).toBe(BookingStatus.completed);
    });

    it('throws ConflictException if the auto-checkout job already completed this booking (race)', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in }));
      repo.updateIfStatus.mockResolvedValue(null);

      await expect(service.checkOut('booking-1', OWNER_DESK)).rejects.toThrow(ConflictException);
    });
  });

  describe('guest checkout with no account', () => {
    const guestDto = {
      propertyId: 'prop-1',
      roomTypeId: 'room-1',
      checkInAt: '2026-06-15T10:00:00.000Z',
      durationHours: 3,
      guestCount: 2,
      guestName: 'Asha Rao',
      guestPhone: '9848012345',
    };

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(now);
      repo.findProperty.mockResolvedValue(buildProperty());
      repo.findRoomType.mockResolvedValue(buildRoomType());
      repo.generateBookingRef.mockResolvedValue('EZY-B-00001');
    });

    afterEach(() => jest.useRealTimers());

    it('books with no guestId and keeps only the hash of a new private token', async () => {
      repo.createWithOverlapCheck.mockImplementation(async (data: Partial<Booking>) => buildBooking({ ...data, id: 'booking-9' }));

      const { booking, accessToken } = await service.createGuestBooking(guestDto);

      expect(accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const data = repo.createWithOverlapCheck.mock.calls[0][0];
      expect(data.guestId).toBeNull();
      expect(data.guestAccessTokenHash).toBe(hashGuestAccessToken(accessToken));
      expect(data.guestAccessTokenHash).not.toContain(accessToken);
      expect(data).toMatchObject({ guestName: 'Asha Rao', guestPhone: '9848012345' });
      expect(booking.id).toBe('booking-9');
    });

    it('opens the booking only with its own token', async () => {
      const token = 'a'.repeat(43);
      repo.findById.mockResolvedValue(buildBooking({ guestId: null, guestAccessTokenHash: hashGuestAccessToken(token) }));

      await expect(service.guestTokenOwner('booking-1', token)).resolves.toEqual({ kind: 'guest_token', bookingId: 'booking-1' });
      await expect(service.guestTokenOwner('booking-1', 'b'.repeat(43))).rejects.toThrow(NotFoundException);
      await expect(service.guestTokenOwner('booking-1', undefined)).rejects.toThrow(NotFoundException);
      await expect(service.guestTokenOwner('booking-1', '')).rejects.toThrow(NotFoundException);
    });

    it("never opens another guest's booking with one guest's token", async () => {
      const mine = 'm'.repeat(43);
      // Booking 2 belongs to someone else (their own token hash).
      repo.findById.mockResolvedValue(
        buildBooking({ id: 'booking-2', guestId: null, guestAccessTokenHash: hashGuestAccessToken('t'.repeat(43)) }),
      );
      await expect(service.guestTokenOwner('booking-2', mine)).rejects.toThrow(NotFoundException);
    });

    it('a token opens nothing on a booking made another way (account or walk-in)', async () => {
      repo.findById.mockResolvedValue(buildBooking({ guestId: 'guest-1', guestAccessTokenHash: null }));
      await expect(service.guestTokenOwner('booking-1', 'x'.repeat(43))).rejects.toThrow(NotFoundException);

      repo.findById.mockResolvedValue(buildBooking({ guestId: null, source: 'walk_in', guestAccessTokenHash: null }));
      await expect(service.guestTokenOwner('booking-1', 'x'.repeat(43))).rejects.toThrow(NotFoundException);
    });

    it('a guest token cannot cancel a booking it does not belong to', async () => {
      repo.findById.mockResolvedValue(buildBooking({ id: 'booking-1', guestId: 'guest-1', status: BookingStatus.confirmed }));
      await expect(service.cancel('booking-1', { kind: 'guest_token', bookingId: 'booking-1' }, {})).rejects.toThrow(
        NotFoundException,
      );
    });

    it('the guest token cancels its own paid booking, under the usual refund rule', async () => {
      const booking = buildBooking({ guestId: null, guestAccessTokenHash: 'h'.repeat(64), status: BookingStatus.confirmed });
      repo.findById.mockResolvedValue(booking);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ ...booking, status: BookingStatus.cancelled, refundAmountPaise: 0 }));
      await service.cancel('booking-1', { kind: 'guest_token', bookingId: 'booking-1' }, {});
      expect(repo.updateIfStatus).toHaveBeenCalledWith(
        'booking-1',
        [BookingStatus.confirmed],
        expect.objectContaining({ status: BookingStatus.cancelled, cancelledBy: 'guest' }),
        expect.any(Function),
      );
    });

    it('previews the refund by the same rule as cancel, and nothing for a booking that is not confirmed', async () => {
      // Check-in 3 h away (now is pinned): a short stay refunds in full.
      const booking = buildBooking({
        guestId: null,
        guestAccessTokenHash: 'h'.repeat(64),
        status: BookingStatus.confirmed,
        durationHours: 3,
        checkInAt: new Date(now.getTime() + 3 * 3_600_000),
        totalAmountPaise: 89900,
      });
      repo.findById.mockResolvedValue(booking);
      const owner = { kind: 'guest_token' as const, bookingId: 'booking-1' };
      await expect(service.cancelPreview('booking-1', owner)).resolves.toEqual({
        canCancel: true,
        refundAmountPaise: calculateBookingRefund(booking),
        totalAmountPaise: 89900,
      });
      expect(calculateBookingRefund(booking)).toBe(89900);

      repo.findById.mockResolvedValue({ ...booking, status: BookingStatus.checked_in });
      await expect(service.cancelPreview('booking-1', owner)).resolves.toMatchObject({ canCancel: false, refundAmountPaise: 0 });

      repo.findById.mockResolvedValue({ ...booking, guestAccessTokenHash: null, guestId: 'guest-1' });
      await expect(service.cancelPreview('booking-1', owner)).rejects.toThrow(NotFoundException);
    });

    it('the hold ends 10 minutes after booking under 24 h, 30 minutes for longer stays, and not once paid', async () => {
      const created = new Date('2026-06-11T12:00:00.000Z');
      await expect(service.holdUntil(buildBooking({ status: BookingStatus.pending_payment, durationHours: 3, createdAt: created }))).resolves.toEqual(
        new Date('2026-06-11T12:10:00.000Z'),
      );
      await expect(service.holdUntil(buildBooking({ status: BookingStatus.pending_payment, durationHours: 24, createdAt: created }))).resolves.toEqual(
        new Date('2026-06-11T12:30:00.000Z'),
      );
      await expect(service.holdUntil(buildBooking({ status: BookingStatus.confirmed }))).resolves.toBeNull();
    });
  });

  describe('cancel', () => {
    it('throws NotFoundException for a booking the guest does not own', async () => {
      repo.findById.mockResolvedValue(buildBooking({ guestId: 'someone-else', status: BookingStatus.confirmed }));
      await expect(service.cancel('booking-1', 'guest-1', {})).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException if the booking is not confirmed', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in }));
      await expect(service.cancel('booking-1', 'guest-1', {})).rejects.toThrow(ConflictException);
    });

    it('refunds 100% for hourly cancellations >= 2 hours before check-in', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T13:00:00.000Z')); // checkIn at 15:00 -> 2hrs out
      const booking = buildBooking({
        source: 'app',
        paymentStatus: 'success',
        status: BookingStatus.confirmed,
        bookingType: BookingType.hourly,
        checkInAt: new Date('2026-06-11T15:00:00.000Z'),
        totalAmountPaise: 283200,
      });
      repo.findById.mockResolvedValue(booking);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.cancelled, refundAmountPaise: 283200 }));

      await service.cancel('booking-1', 'guest-1', { reason: 'change of plans' });

      expect(repo.updateIfStatus).toHaveBeenCalledWith('booking-1', [BookingStatus.confirmed], {
        status: BookingStatus.cancelled,
        cancelledAt: expect.any(Date),
        cancelledBy: 'guest',
        cancelReason: 'change of plans',
        refundAmountPaise: 283200,
      }, expect.any(Function));
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_CANCELLED,
        expect.objectContaining({ refundAmountPaise: 283200, reason: 'change of plans' }),
      );
      // Every refund tells the owner (the cancel email already tells the guest).
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_REFUNDED,
        expect.objectContaining({ amountPaise: 283200, notifyGuest: false }),
      );
      // The refund legs are posted inside the cancel transaction, memo refund_due.
      const afterWrite = repo.updateIfStatus.mock.calls[0][3];
      await afterWrite('tx', booking);
      const txn = ledger.post.mock.calls[0][0];
      expect(ledger.post.mock.calls[0][1]).toBe('tx');
      expect(txn.legs.every((l: { memo: string }) => l.memo === 'refund_due')).toBe(true);
      expect(txn.legs.find((l: { account: string }) => l.account === 'guest_clearing')).toMatchObject({ direction: 'credit', amountPaise: 283200 });
      jest.useRealTimers();
    });

    it('refunds 0% for hourly cancellations < 2 hours before check-in', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T14:00:00.000Z')); // checkIn at 15:00 -> 1hr out
      const booking = buildBooking({
        status: BookingStatus.confirmed,
        bookingType: BookingType.hourly,
        checkInAt: new Date('2026-06-11T15:00:00.000Z'),
        totalAmountPaise: 283200,
      });
      repo.findById.mockResolvedValue(booking);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.cancelled, refundAmountPaise: 0 }));

      await service.cancel('booking-1', 'guest-1', {});

      expect(repo.updateIfStatus).toHaveBeenCalledWith(
        'booking-1',
        [BookingStatus.confirmed],
        expect.objectContaining({ refundAmountPaise: 0 }),
        expect.any(Function),
      );
      jest.useRealTimers();
    });

    it('refunds 100% for fullday cancellations >= 24 hours before check-in', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-10T15:00:00.000Z')); // checkIn at +1 day -> 24hrs out
      const booking = buildBooking({
        status: BookingStatus.confirmed,
        bookingType: BookingType.fullday,
        durationHours: 24,
        checkInAt: new Date('2026-06-11T15:00:00.000Z'),
        totalAmountPaise: 590000,
      });
      repo.findById.mockResolvedValue(booking);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.cancelled, refundAmountPaise: 590000 }));

      await service.cancel('booking-1', 'guest-1', {});

      expect(repo.updateIfStatus).toHaveBeenCalledWith(
        'booking-1',
        [BookingStatus.confirmed],
        expect.objectContaining({ refundAmountPaise: 590000 }),
        expect.any(Function),
      );
      jest.useRealTimers();
    });

    it('refunds 50% for fullday cancellations < 24 hours before check-in', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T00:00:00.000Z')); // checkIn at 15:00 -> 15hrs out
      const booking = buildBooking({
        status: BookingStatus.confirmed,
        bookingType: BookingType.fullday,
        durationHours: 24,
        checkInAt: new Date('2026-06-11T15:00:00.000Z'),
        totalAmountPaise: 590000,
      });
      repo.findById.mockResolvedValue(booking);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.cancelled, refundAmountPaise: 295000 }));

      await service.cancel('booking-1', 'guest-1', {});

      expect(repo.updateIfStatus).toHaveBeenCalledWith(
        'booking-1',
        [BookingStatus.confirmed],
        expect.objectContaining({ refundAmountPaise: 295000 }),
        expect.any(Function),
      );
      jest.useRealTimers();
    });

    it('throws ConflictException if the booking was already checked in by the time cancel is processed (race)', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T13:00:00.000Z'));
      const booking = buildBooking({
        status: BookingStatus.confirmed,
        bookingType: BookingType.hourly,
        checkInAt: new Date('2026-06-11T15:00:00.000Z'),
      });
      repo.findById.mockResolvedValue(booking);
      repo.updateIfStatus.mockResolvedValue(null);

      await expect(service.cancel('booking-1', 'guest-1', {})).rejects.toThrow(ConflictException);
      jest.useRealTimers();
    });
  });

  describe('scheduled lifecycle jobs', () => {
    it('runAutoCheckout completes checked_in bookings past checkOutAt and emits booking.checked_out', async () => {
      const due = buildBooking({ status: BookingStatus.checked_in, checkOutAt: new Date('2026-06-11T11:00:00.000Z') });
      repo.findCheckedInPastCheckout.mockResolvedValue([due]);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.completed }));

      const count = await service.runAutoCheckout(now);

      // Only stays 12 h past check-out are closed; the desk handles overdue guests.
      expect(repo.findCheckedInPastCheckout).toHaveBeenCalledWith(new Date(now.getTime() - 12 * 60 * 60 * 1000));
      expect(repo.updateIfStatus).toHaveBeenCalledWith(due.id, [BookingStatus.checked_in], {
        status: BookingStatus.completed,
        checkedOutAt: due.checkOutAt,
      });
      expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_CHECKED_OUT, expect.objectContaining({ bookingId: due.id }));
      expect(count).toBe(1);
    });

    it('runAutoCheckout skips a booking the guest already checked out manually (race) and does not emit', async () => {
      const due = buildBooking({ status: BookingStatus.checked_in, checkOutAt: new Date('2026-06-11T11:00:00.000Z') });
      repo.findCheckedInPastCheckout.mockResolvedValue([due]);
      repo.updateIfStatus.mockResolvedValue(null);

      const count = await service.runAutoCheckout(now);

      expect(events.emit).not.toHaveBeenCalled();
      expect(count).toBe(0);
    });

    it('runNoShowDetection marks confirmed bookings past the grace period as no_show', async () => {
      const due = buildBooking({ status: BookingStatus.confirmed, checkInAt: new Date('2026-06-11T11:00:00.000Z') });
      repo.findConfirmedPastNoShowGrace.mockResolvedValue([due]);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.no_show }));

      const count = await service.runNoShowDetection(now);

      // 15 min for stays under 3 h, 30 min otherwise.
      expect(repo.findConfirmedPastNoShowGrace).toHaveBeenCalledWith(
        new Date(now.getTime() - 15 * 60 * 1000),
        new Date(now.getTime() - 30 * 60 * 1000),
      );
      expect(repo.updateIfStatus).toHaveBeenCalledWith(due.id, [BookingStatus.confirmed], {
        status: BookingStatus.no_show,
        noShowAt: now,
      });
      expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_NO_SHOW, expect.objectContaining({ bookingId: due.id }));
      expect(count).toBe(1);
    });

    it('runNoShowDetection skips a booking the guest just checked into (race) and does not emit', async () => {
      const due = buildBooking({ status: BookingStatus.confirmed, checkInAt: new Date('2026-06-11T11:00:00.000Z') });
      repo.findConfirmedPastNoShowGrace.mockResolvedValue([due]);
      repo.updateIfStatus.mockResolvedValue(null);

      const count = await service.runNoShowDetection(now);

      expect(events.emit).not.toHaveBeenCalled();
      expect(count).toBe(0);
    });

    it('runPaymentTimeouts cancels stale pending_payment bookings with payment_timeout reason', async () => {
      const due = buildBooking({ status: BookingStatus.pending_payment });
      repo.findPendingPaymentTimedOut.mockResolvedValue([due]);
      repo.updateIfStatus.mockResolvedValue(buildBooking({ status: BookingStatus.cancelled, cancelReason: 'payment_timeout' }));

      const count = await service.runPaymentTimeouts(now);

      // shortStayHoldMinutes (10) for stays under 24 h, 30 min otherwise.
      expect(repo.findPendingPaymentTimedOut).toHaveBeenCalledWith(
        new Date(now.getTime() - 10 * 60 * 1000),
        new Date(now.getTime() - 30 * 60 * 1000),
      );
      expect(repo.updateIfStatus).toHaveBeenCalledWith(due.id, [BookingStatus.pending_payment], {
        status: BookingStatus.cancelled,
        cancelledAt: now,
        cancelledBy: 'system',
        cancelReason: 'payment_timeout',
        refundAmountPaise: 0,
      });
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_CANCELLED,
        expect.objectContaining({ bookingId: due.id, reason: 'payment_timeout', refundAmountPaise: 0 }),
      );
      expect(count).toBe(1);
    });

    it('runPaymentTimeouts skips a booking the guest just paid for (race) and does not emit', async () => {
      const due = buildBooking({ status: BookingStatus.pending_payment });
      repo.findPendingPaymentTimedOut.mockResolvedValue([due]);
      repo.updateIfStatus.mockResolvedValue(null);

      const count = await service.runPaymentTimeouts(now);

      expect(events.emit).not.toHaveBeenCalled();
      expect(count).toBe(0);
    });
  });

  describe('concurrent booking — slot race condition (E18)', () => {
    const baseDto = {
      propertyId: 'prop-1',
      roomTypeId: 'room-1',
      bookingType: BookingType.hourly,
      checkInAt: '2026-06-11T15:00:00.000Z',
      durationHours: 3,
      guestCount: 1,
    };

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(now); // keep checkInAt a valid future instant
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('converts SlotUnavailableError into ConflictException for the losing request', async () => {
      repo.findProperty.mockResolvedValue(buildProperty());
      repo.findRoomType.mockResolvedValue(buildRoomType());
      repo.generateBookingRef.mockResolvedValue('PPH-B-TEST');
      // Simulate the database serializable transaction rejecting the second writer
      repo.createWithOverlapCheck.mockRejectedValue(new SlotUnavailableError('Room fully booked for this slot'));

      await expect(service.createBooking('guest-2', baseDto)).rejects.toThrow(ConflictException);
    });

    it('allows the winning request to succeed even when the other guest races', async () => {
      const booking = buildBooking({ status: BookingStatus.pending_payment });
      repo.findProperty.mockResolvedValue(buildProperty());
      repo.findRoomType.mockResolvedValue(buildRoomType());
      repo.generateBookingRef.mockResolvedValue('PPH-B-TEST');
      // First write succeeds
      repo.createWithOverlapCheck.mockResolvedValueOnce(booking);

      const result = await service.createBooking('guest-1', baseDto);
      expect(result.status).toBe(BookingStatus.pending_payment);
    });

    it('does NOT emit booking.created on a SlotUnavailableError', async () => {
      repo.findProperty.mockResolvedValue(buildProperty());
      repo.findRoomType.mockResolvedValue(buildRoomType());
      repo.generateBookingRef.mockResolvedValue('PPH-B-TEST');
      repo.createWithOverlapCheck.mockRejectedValue(new SlotUnavailableError());

      await expect(service.createBooking('guest-2', baseDto)).rejects.toThrow();
      expect(events.emit).not.toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_CREATED, expect.anything());
    });
  });
  describe('calculateBookingRefund (by stay length, not the label)', () => {
    afterEach(() => jest.useRealTimers());

    it('uses the under-24 h rule for a short stay even if it is labelled fullday', () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T00:00:00.000Z')); // 15 h before check-in
      const b = buildBooking({ bookingType: BookingType.fullday, durationHours: 5, totalAmountPaise: 100000 });
      expect(calculateBookingRefund(b)).toBe(100000);
    });

    it('uses the 24 h+ rule (50 % inside 24 h) for multi-day stays', () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T00:00:00.000Z'));
      const b = buildBooking({ bookingType: BookingType.hourly, durationHours: 26, totalAmountPaise: 100001 });
      expect(calculateBookingRefund(b)).toBe(50000);
    });
  });

  describe('checkIn grace by stay length', () => {
    afterEach(() => jest.useRealTimers());

    it('closes the window after 15 minutes for stays under 3 hours', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-11T15:16:00.000Z'));
      repo.findById.mockResolvedValue(
        buildBooking({ status: BookingStatus.confirmed, qrCode: 'valid-token', durationHours: 2 }),
      );
      await expect(service.checkIn('booking-1', { qrCode: 'valid-token' }, OWNER_DESK)).rejects.toThrow(
        ConflictException,
      );
    });

    it('does not let a walk-in booking (no guest account) be checked in by a guest', async () => {
      repo.findById.mockResolvedValue(buildBooking({ guestId: null, status: BookingStatus.confirmed }));
      await expect(service.checkIn('booking-1', { qrCode: 'x' }, GUEST)).rejects.toThrow(NotFoundException);
      await expect(service.cancel('booking-1', 'guest-1', {})).rejects.toThrow(NotFoundException);
    });
  });

  describe('public quote and availability', () => {
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(now);
      repo.findProperty.mockResolvedValue(buildProperty());
      repo.findRoomType.mockResolvedValue(buildRoomType());
    });
    afterEach(() => jest.useRealTimers());

    it('quotes a capped price with GST and the allowed range, without the internal snapshot', async () => {
      const q = await service.getPublicQuote('prop-1', 'room-1', 8);
      expect(q).toEqual(
        expect.objectContaining({
          hours: 8,
          basePaise: 500000,
          capApplied: true,
          gstRatePct: 5,
          gstPaise: 25000,
          totalPaise: 525000,
          capFromHours: 7,
          minHours: 3,
          maxHours: 168,
        }),
      );
      expect(q).not.toHaveProperty('snapshot');
    });

    it('rejects a stay below the hotel minimum', async () => {
      await expect(service.getPublicQuote('prop-1', 'room-1', 2)).rejects.toThrow(BadRequestException);
    });

    it('404s for a property that is not live', async () => {
      repo.findProperty.mockResolvedValue(buildProperty({ isActive: false }));
      await expect(service.getPublicQuote('prop-1', 'room-1', 3)).rejects.toThrow(NotFoundException);
    });

    it('lists 30-minute start times in the IST window with the longest stay that fits', async () => {
      // One of two rooms is busy 10:00–13:00 IST on 2026-06-15; the other from 12:00 IST.
      prisma.booking.findMany.mockResolvedValue([
        { checkInAt: new Date('2026-06-15T04:30:00.000Z'), blockedUntil: new Date('2026-06-15T07:30:00.000Z') },
        { checkInAt: new Date('2026-06-15T06:30:00.000Z'), blockedUntil: new Date('2026-06-20T00:00:00.000Z') },
      ]);

      const result = await service.getPublicAvailability('prop-1', 'room-1', '2026-06-15');

      expect(result).toEqual(expect.objectContaining({ date: '2026-06-15', roomTypeId: 'room-1', minHours: 3, maxHours: 168 }));
      expect(result.slots[0]).toEqual({
        startAt: '2026-06-15T00:30:00.000Z',
        label: '6:00 AM',
        maxHours: 5, // 06:00 + 5 h + 30-min buffer = 11:30 < 12:00 IST
        fromPricePaise: 240000,
      });
      expect(result.slots.every((slot) => slot.maxHours >= 3)).toBe(true);
    });
  });

  describe('previewPricing', () => {
    it('checks the rates against PlatformSettings and previews capped prices', async () => {
      const r = await service.previewPricing({ hourlyRatePaise: 50000, fulldayRatePaise: 150000, hours: [3, 6] });
      expect(r.errors).toHaveLength(1); // day price under 4× hourly
      expect(r.capFromHours).toBe(3);
      expect(r.quotes.map((q) => q.basePaise)).toEqual([150000, 150000]);
    });
  });

  describe('owner analytics and dashboard', () => {
    it('groups revenue by IST day and reports the length mix and average hours', async () => {
      repo.findForAnalytics.mockResolvedValue([
        // 19:00 UTC on the 10th is 00:30 IST on the 11th
        { createdAt: new Date('2026-06-10T19:00:00.000Z'), totalAmountPaise: 1000, status: BookingStatus.completed, bookingType: BookingType.hourly, durationHours: 2, source: 'app' },
        { createdAt: new Date('2026-06-11T05:00:00.000Z'), totalAmountPaise: 2000, status: BookingStatus.confirmed, bookingType: BookingType.hourly, durationHours: 5, source: 'walk_in' },
        { createdAt: new Date('2026-06-11T06:00:00.000Z'), totalAmountPaise: 3000, status: BookingStatus.completed, bookingType: BookingType.fullday, durationHours: 26, source: 'app' },
        { createdAt: new Date('2026-06-11T07:00:00.000Z'), totalAmountPaise: 9999, status: BookingStatus.cancelled, bookingType: BookingType.hourly, durationHours: 3, source: 'app' },
      ]);

      // 2 sellable AC rooms (3 − 1 out of order) + a paused suite.
      prisma.roomType.findMany.mockResolvedValueOnce([
        { count: 3, outOfOrderCount: 1, isPaused: false },
        { count: 2, outOfOrderCount: 0, isPaused: true },
      ]);
      const r = await service.getOwnerAnalytics('prop-1', 30);

      expect(r.revenueByDay).toEqual([{ date: '2026-06-11', revenuePaise: 6000 }]);
      expect(r.lengthMix).toEqual([
        { bucket: '<3h', count: 1 },
        { bucket: '3–6h', count: 1 },
        { bucket: '6–12h', count: 0 },
        { bucket: '12–24h', count: 0 },
        { bucket: 'multi-day', count: 1 },
      ]);
      expect(r.totals).toMatchObject({ avgHours: 11, avgHoursPerStay: 11, roomHoursSold: 33, roomHoursSellable: 2 * 30 * 24 });
      expect(r.bySource).toEqual({ app: 3, walk_in: 1 });
    });

    it('lengthBucket edges', () => {
      expect(lengthBucket(2)).toBe('<3h');
      expect(lengthBucket(3)).toBe('3–6h');
      expect(lengthBucket(6)).toBe('6–12h');
      expect(lengthBucket(12)).toBe('12–24h');
      expect(lengthBucket(24)).toBe('12–24h');
      expect(lengthBucket(25)).toBe('multi-day');
    });
  });
});
