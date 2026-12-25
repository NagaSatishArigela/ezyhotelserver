import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Booking, BookingAdminActionType, BookingStatus, BookingType, PaymentStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { DOMAIN_EVENTS } from '../../../../common/events/domain-events';
import { BookingsRepository, SlotUnavailableError, StaleBookingError } from '../../bookings.repository';
import { PricingService } from '../../pricing/pricing.service';
import { AdminBookingsRepository } from '../admin-bookings.repository';
import { AdminBookingsService } from '../admin-bookings.service';

const now = new Date('2026-06-13T12:00:00.000Z');

function buildBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: 'booking-1',
    bookingRef: 'PPH-B-00001',
    propertyId: 'prop-1',
    roomTypeId: 'room-1',
    ownerId: 'owner-1',
    guestId: 'guest-1',
    bookingType: BookingType.hourly,
    checkInAt: new Date('2026-06-13T15:00:00.000Z'),
    checkOutAt: new Date('2026-06-13T18:00:00.000Z'),
    blockedUntil: new Date('2026-06-13T18:30:00.000Z'),
    durationHours: 3,
    guestCount: 2,
    gstRatePct: new Decimal('5.00'),
    source: 'app',
    baseAmountPaise: 240000,
    gstAmountPaise: 12000,
    platformFeePaise: 36000,
    totalAmountPaise: 252000,
    status: BookingStatus.confirmed,
    paymentStatus: PaymentStatus.success,
    paymentRef: 'mock_ref',
    qrCode: null,
    checkedInAt: null,
    checkedOutAt: null,
    cancelledAt: null,
    cancelledBy: null,
    cancelReason: null,
    refundAmountPaise: null,
    noShowAt: null,
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    extensionAmountPaise: null,
    isFlagged: false,
    flagType: null,
    flagNotes: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Booking;
}

describe(AdminBookingsService.name, () => {
  const bookingsRepo = {
    findById: jest.fn(),
    findProperty: jest.fn(),
    findRoomType: jest.fn(),
    update: jest.fn(),
    updateIfStatus: jest.fn(),
    extendWithCapacityCheck: jest.fn(),
  };
  const ledger = { post: jest.fn() };
  const prisma = {
    platformSettings: { upsert: jest.fn() },
    bookingExtension: { aggregate: jest.fn(async () => ({ _sum: { amountPaise: null } })) },
    booking: { findMany: jest.fn(async () => []) },
  };
  const repo = {
    findManyForAdmin: jest.fn(),
    getKpis: jest.fn(),
    findActive: jest.fn(),
    findDetailRow: jest.fn(),
    findGuestContact: jest.fn(),
    findPropertyArea: jest.fn(),
    findAdminActions: jest.fn(),
    createAdminAction: jest.fn(),
  };
  const events = {
    emit: jest.fn(),
    on: jest.fn(),
  };

  let service: AdminBookingsService;

  beforeEach(() => {
    jest.clearAllMocks();
    repo.findAdminActions.mockResolvedValue([]);
    repo.findPropertyArea.mockResolvedValue({ id: 'prop-1', name: 'Sunrise Hotel', city: 'Pune', area: 'Kothrud' });
    repo.findGuestContact.mockResolvedValue({ phone: '9876543210', email: 'guest@example.com' });
    prisma.platformSettings.upsert.mockResolvedValue({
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
    });
    bookingsRepo.findProperty.mockResolvedValue({ id: 'prop-1', bookingPolicy: 'both', cleaningBufferMinutes: 30 });
    bookingsRepo.findRoomType.mockResolvedValue({
      id: 'room-1',
      propertyId: 'prop-1',
      count: 2,
      outOfOrderCount: 0,
      isPaused: false,
      hourlyRatePaise: 80000,
      fulldayRatePaise: 500000,
    });
    service = new AdminBookingsService(
      bookingsRepo as unknown as BookingsRepository,
      repo as unknown as AdminBookingsRepository,
      events as never,
      new PricingService(prisma as never),
      prisma as never,
      ledger as never,
    );
  });

  describe('list', () => {
    it('throws BadRequestException when amountMin > amountMax', async () => {
      repo.findManyForAdmin.mockResolvedValue({ items: [], total: 0 });
      await expect(
        service.list({ page: 1, limit: 50, sort: 'createdAt', order: 'desc', amountMin: 500, amountMax: 100 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('defaults the date range to the last 7 days and maps rows', async () => {
      repo.findManyForAdmin.mockResolvedValue({
        items: [
          {
            id: 'booking-1',
            booking_ref: 'PPH-B-00001',
            property_id: 'prop-1',
            room_type_id: 'room-1',
            owner_id: 'owner-1',
            guest_id: 'guest-1',
            booking_type: BookingType.hourly,
            check_in_at: new Date('2026-06-13T15:00:00.000Z'),
            check_out_at: new Date('2026-06-13T18:00:00.000Z'),
            duration_hours: 3,
            guest_count: 2,
            total_amount_paise: 283200,
            status: BookingStatus.confirmed,
            payment_status: PaymentStatus.success,
            refund_amount_paise: null,
            is_flagged: false,
            created_at: now,
            property_name: 'Sunrise Hotel',
            city: 'Pune',
            guest_phone: '9876543210',
          },
        ],
        total: 1,
      });

      const result = await service.list({ page: 1, limit: 50, sort: 'createdAt', order: 'desc' });

      expect(result.total).toBe(1);
      expect(result.items[0]).toMatchObject({
        id: 'booking-1',
        bookingRef: 'PPH-B-00001',
        propertyName: 'Sunrise Hotel',
        city: 'Pune',
        guestPhone: '9876543210',
      });

      const filters = repo.findManyForAdmin.mock.calls[0][0];
      expect(filters.dateTo.getTime() - filters.dateFrom.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
    });
  });

  describe('kpis', () => {
    it('computes rates from the raw counts', async () => {
      repo.getKpis.mockResolvedValue({
        total_bookings: 10n,
        total_gbv_paise: 1000000n,
        cancelled_count: 2n,
        no_show_count: 1n,
      });

      const result = await service.kpis({});

      expect(result).toEqual({
        totalBookings: 10,
        totalGbvPaise: 1000000,
        cancellationRate: 20,
        avgBookingValuePaise: 100000,
        noShowRate: 10,
      });
    });

    it('returns zeroes when there are no bookings', async () => {
      repo.getKpis.mockResolvedValue({
        total_bookings: 0n,
        total_gbv_paise: 0n,
        cancelled_count: 0n,
        no_show_count: 0n,
      });

      const result = await service.kpis({});

      expect(result).toEqual({
        totalBookings: 0,
        totalGbvPaise: 0,
        cancellationRate: 0,
        avgBookingValuePaise: 0,
        noShowRate: 0,
      });
    });
  });

  describe('active', () => {
    it('computes timeRemainingSeconds and isOverdue', async () => {
      jest.useFakeTimers().setSystemTime(now);
      repo.findActive.mockResolvedValue([
        {
          id: 'booking-1',
          booking_ref: 'PPH-B-00001',
          property_id: 'prop-1',
          room_type_id: 'room-1',
          owner_id: 'owner-1',
          guest_id: 'guest-1',
          booking_type: BookingType.hourly,
          check_in_at: new Date('2026-06-13T09:00:00.000Z'),
          check_out_at: new Date('2026-06-13T11:00:00.000Z'), // 1hr overdue
          duration_hours: 2,
          guest_count: 2,
          total_amount_paise: 100000,
          status: BookingStatus.checked_in,
          payment_status: PaymentStatus.success,
          refund_amount_paise: null,
          is_flagged: false,
          created_at: now,
          property_name: 'Sunrise Hotel',
          city: 'Pune',
          guest_phone: '9876543210',
        },
      ]);

      const [item] = await service.active();

      expect(item.isOverdue).toBe(true);
      expect(item.timeRemainingSeconds).toBe(-3600);
      jest.useRealTimers();
    });
  });

  describe('getDetail', () => {
    it('throws NotFoundException when the booking does not exist', async () => {
      bookingsRepo.findById.mockResolvedValue(null);
      await expect(service.getDetail('missing')).rejects.toThrow(NotFoundException);
    });

    it('builds a sorted timeline from booking timestamps and admin actions', async () => {
      bookingsRepo.findById.mockResolvedValue(
        buildBooking({
          checkedInAt: new Date('2026-06-13T15:05:00.000Z'),
          checkedOutAt: new Date('2026-06-13T18:10:00.000Z'),
        }),
      );
      repo.findAdminActions.mockResolvedValue([
        {
          id: 'action-1',
          bookingId: 'booking-1',
          adminId: 'admin-1',
          action: BookingAdminActionType.flag,
          reasonCategory: null,
          reasonText: null,
          metadata: { flagType: 'suspicious' },
          createdAt: new Date('2026-06-13T16:00:00.000Z'),
        },
      ]);

      const detail = await service.getDetail('booking-1');

      expect(detail.property).toMatchObject({ name: 'Sunrise Hotel', city: 'Pune' });
      expect(detail.guest).toMatchObject({ phone: '9876543210', email: 'guest@example.com' });

      const labels = detail.timeline.map((entry) => entry.label);
      expect(labels).toEqual(['Created', 'Checked In', 'Flagged: suspicious', 'Completed']);
    });
  });

  describe('void', () => {
    it('throws ConflictException when the booking is no longer confirmed', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.checked_in }));
      bookingsRepo.updateIfStatus.mockResolvedValue(null);

      await expect(
        service.void('booking-1', 'admin-1', { reasonCategory: 'fraud' }),
      ).rejects.toThrow(ConflictException);
    });

    it('voids a confirmed booking, refunds 100% and emits booking.voided', async () => {
      const booking = buildBooking();
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.updateIfStatus.mockResolvedValue({
        ...booking,
        status: BookingStatus.voided,
        paymentStatus: PaymentStatus.refunded,
        refundAmountPaise: booking.totalAmountPaise,
      });

      const result = await service.void('booking-1', 'admin-1', {
        reasonCategory: 'fraud',
        reasonText: 'Stolen card',
      });

      expect(result.status).toBe(BookingStatus.voided);
      expect(bookingsRepo.updateIfStatus).toHaveBeenCalledWith('booking-1', [BookingStatus.confirmed], {
        status: BookingStatus.voided,
        voidedAt: expect.any(Date),
        voidedBy: 'admin-1',
        voidReason: 'Stolen card',
        paymentStatus: PaymentStatus.refunded,
        refundAmountPaise: booking.totalAmountPaise,
      }, expect.any(Function));
      expect(repo.createAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({ bookingId: 'booking-1', action: BookingAdminActionType.void }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_VOIDED,
        expect.objectContaining({ bookingId: 'booking-1', refundAmountPaise: booking.totalAmountPaise }),
      );
    });
  });

  describe('cancel', () => {
    it('cancels a confirmed booking with admin attribution', async () => {
      const booking = buildBooking({ checkInAt: new Date(now.getTime() + 3 * 60 * 60 * 1000) });
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.updateIfStatus.mockResolvedValue({ ...booking, status: BookingStatus.cancelled });

      jest.useFakeTimers().setSystemTime(now);
      const result = await service.cancel('booking-1', 'admin-1', { reasonCategory: 'admin_decision' });
      jest.useRealTimers();

      expect(result.status).toBe(BookingStatus.cancelled);
      expect(bookingsRepo.updateIfStatus).toHaveBeenCalledWith(
        'booking-1',
        [BookingStatus.confirmed],
        expect.objectContaining({ status: BookingStatus.cancelled, cancelledBy: 'admin:admin-1' }),
        expect.any(Function),
      );
    });

    it('throws ConflictException on a race with the guest', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking());
      bookingsRepo.updateIfStatus.mockResolvedValue(null);

      await expect(
        service.cancel('booking-1', 'admin-1', { reasonCategory: 'admin_decision' }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('refund', () => {
    it('throws ConflictException for a booking in a non-refundable state', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.pending_payment }));

      await expect(
        service.refund('booking-1', 'admin-1', { amountPaise: 1000, reasonCategory: 'goodwill' }),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException when amount exceeds the refundable balance', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking({ refundAmountPaise: 100000 }));

      await expect(
        service.refund('booking-1', 'admin-1', { amountPaise: 200000, reasonCategory: 'goodwill' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('posts proportional refund legs (memo refund_due) in the same transaction', async () => {
      const booking = buildBooking();
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.updateIfStatus.mockResolvedValue({ ...booking, refundAmountPaise: 126000, paymentStatus: PaymentStatus.refunded });
      await service.refund('booking-1', 'admin-1', { amountPaise: 126000, reasonCategory: 'goodwill' });
      const afterWrite = bookingsRepo.updateIfStatus.mock.calls[0][3];
      await afterWrite('tx');
      const [txn, tx] = ledger.post.mock.calls[0];
      expect(tx).toBe('tx');
      const debit = txn.legs.filter((l: { direction: string }) => l.direction === 'debit').reduce((a: number, l: { amountPaise: number }) => a + l.amountPaise, 0);
      expect(debit).toBe(126000);
      expect(txn.legs).toContainEqual(expect.objectContaining({ account: 'guest_clearing', direction: 'credit', amountPaise: 126000, memo: 'refund_due' }));
      expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_REFUNDED, expect.objectContaining({ amountPaise: 126000, refundedBy: 'Ezyhotels support' }));
    });

    it('logs refund_partial for a partial refund and emits booking.refunded', async () => {
      const booking = buildBooking();
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.updateIfStatus.mockResolvedValue({
        ...booking,
        refundAmountPaise: 50000,
        paymentStatus: PaymentStatus.refunded,
      });

      await service.refund('booking-1', 'admin-1', { amountPaise: 50000, reasonCategory: 'goodwill' });

      expect(repo.createAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: BookingAdminActionType.refund_partial }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_REFUNDED,
        expect.objectContaining({ amountPaise: 50000, isPartial: true }),
      );
    });

    it('logs refund_full when the cumulative refund equals the total amount', async () => {
      const booking = buildBooking();
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.updateIfStatus.mockResolvedValue({
        ...booking,
        refundAmountPaise: booking.totalAmountPaise,
        paymentStatus: PaymentStatus.refunded,
      });

      await service.refund('booking-1', 'admin-1', {
        amountPaise: booking.totalAmountPaise,
        reasonCategory: 'goodwill',
      });

      expect(repo.createAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: BookingAdminActionType.refund_full }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_REFUNDED,
        expect.objectContaining({ isPartial: false }),
      );
    });
  });

  describe('forceCheckout', () => {
    it('throws ConflictException if the booking is not checked in', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.confirmed }));
      bookingsRepo.updateIfStatus.mockResolvedValue(null);

      await expect(
        service.forceCheckout('booking-1', 'admin-1', { reasonText: 'Guest left' }),
      ).rejects.toThrow(ConflictException);
    });

    it('completes the booking and records overstayMinutes when past checkout', async () => {
      const booking = buildBooking({
        status: BookingStatus.checked_in,
        checkOutAt: new Date('2026-06-13T10:00:00.000Z'),
      });
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.updateIfStatus.mockResolvedValue({ ...booking, status: BookingStatus.completed });

      jest.useFakeTimers().setSystemTime(now); // 2hrs after checkOutAt
      await service.forceCheckout('booking-1', 'admin-1', { reasonText: 'Guest left' });
      jest.useRealTimers();

      expect(repo.createAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: BookingAdminActionType.force_checkout,
          metadata: { overstayMinutes: 120 },
        }),
      );
    });
  });

  describe('extend', () => {
    const checkedInBooking = buildBooking({
      status: BookingStatus.checked_in,
      checkOutAt: new Date('2026-06-13T18:00:00.000Z'),
    });
    const reasonText = 'Guest asked at the desk, desk offline';

    it('throws ConflictException if the booking is not checked in', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.confirmed }));

      await expect(service.extend('booking-1', 'admin-1', { hours: 2, reasonText })).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException if the extension is not whole hours', async () => {
      bookingsRepo.findById.mockResolvedValue(checkedInBooking);

      await expect(service.extend('booking-1', 'admin-1', { hours: 1.5, reasonText })).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException past the longest stay', async () => {
      bookingsRepo.findById.mockResolvedValue(checkedInBooking);

      await expect(service.extend('booking-1', 'admin-1', { hours: 166, reasonText })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws ConflictException if no room is free for the added hours', async () => {
      bookingsRepo.findById.mockResolvedValue(checkedInBooking);
      bookingsRepo.extendWithCapacityCheck.mockRejectedValue(new SlotUnavailableError());

      await expect(service.extend('booking-1', 'admin-1', { hours: 2, reasonText })).rejects.toThrow(ConflictException);
    });

    it('throws ConflictException if the booking moved meanwhile', async () => {
      bookingsRepo.findById.mockResolvedValue(checkedInBooking);
      bookingsRepo.extendWithCapacityCheck.mockRejectedValue(new StaleBookingError());

      await expect(service.extend('booking-1', 'admin-1', { hours: 2, reasonText })).rejects.toThrow(
        ConflictException,
      );
    });

    it('prices the extra hours, records them as due (no money columns, no ledger) and emits booking.extended', async () => {
      bookingsRepo.findById.mockResolvedValue(checkedInBooking);
      bookingsRepo.extendWithCapacityCheck.mockResolvedValue({
        booking: { ...checkedInBooking, checkOutAt: new Date('2026-06-13T20:00:00.000Z'), durationHours: 5 },
        extension: { id: 'ext-1' },
      });

      await service.extend('booking-1', 'admin-1', { hours: 2, reasonText });

      // 3 h → 5 h at ₹800/h (cap ₹5,000): +₹1,600 base, 5 % GST = ₹80.
      const args = bookingsRepo.extendWithCapacityCheck.mock.calls[0][0];
      expect(args).toMatchObject({
        bookingId: 'booking-1',
        roomTypeId: 'room-1',
        expectedCheckOutAt: new Date('2026-06-13T18:00:00.000Z'),
        windowStart: new Date('2026-06-13T18:00:00.000Z'),
        newBlockedUntil: new Date('2026-06-13T20:30:00.000Z'),
        bookingUpdate: {
          checkOutAt: new Date('2026-06-13T20:00:00.000Z'),
          blockedUntil: new Date('2026-06-13T20:30:00.000Z'),
          durationHours: 5,
          fullDays: 0,
          extraHours: 5,
          extensionAmountPaise: 168000,
        },
        extension: {
          hoursAdded: 2,
          amountPaise: 160000,
          gstPaise: 8000,
          actor: 'admin',
          actorUserId: 'admin-1',
          paymentRef: null,
        },
      });
      expect(args.extension.reason).toContain(reasonText);
      expect(args.extension.reason).toContain('not collected');
      expect(args.bookingUpdate).not.toHaveProperty('baseAmountPaise');
      expect(args.bookingUpdate).not.toHaveProperty('totalAmountPaise');
      expect(args.afterWrite).toBeUndefined();

      expect(repo.createAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: BookingAdminActionType.extend,
          reasonText,
          metadata: expect.objectContaining({ hoursAdded: 2, amountDuePaise: 168000, collected: false }),
        }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_EXTENDED,
        expect.objectContaining({ extensionAmountPaise: 168000 }),
      );
    });

    it('charges nothing more once the full-day cap is reached', async () => {
      bookingsRepo.findById.mockResolvedValue(
        buildBooking({ status: BookingStatus.checked_in, durationHours: 8, baseAmountPaise: 500000 }),
      );
      bookingsRepo.extendWithCapacityCheck.mockResolvedValue({ booking: checkedInBooking, extension: { id: 'ext-2' } });

      await service.extend('booking-1', 'admin-1', { hours: 4, reasonText });

      expect(bookingsRepo.extendWithCapacityCheck.mock.calls[0][0].extension).toMatchObject({ amountPaise: 0, gstPaise: 0 });
    });

    it('prices against alreadyChargedBase (desk + admin extensions) at the booking snapshot rates', async () => {
      // 3 h booked at ₹800/h (snapshot); the room is now ₹2,000/h. A desk
      // extension already took 2 h (₹1,600). 5 h → 7 h: min(7×800, 5,000) − (2,400 + 1,600) = ₹1,000.
      bookingsRepo.findById.mockResolvedValue(
        buildBooking({
          status: BookingStatus.checked_in,
          durationHours: 5,
          pricingSnapshot: { hourlyRatePaise: 80000, fulldayRatePaise: 500000 },
        } as never),
      );
      bookingsRepo.findRoomType.mockResolvedValue({ id: 'room-1', count: 2, outOfOrderCount: 0, isPaused: false, hourlyRatePaise: 200000, fulldayRatePaise: 900000 });
      prisma.bookingExtension.aggregate.mockResolvedValueOnce({ _sum: { amountPaise: 160000 } } as never);
      const q = await service.extendQuote('booking-1', 2);
      expect(q).toMatchObject({ amountPaise: 100000, gstPaise: 5000, amountDuePaise: 105000, available: true, capApplied: true });
    });

    it('quote says unavailable when the next guest needs the room', async () => {
      bookingsRepo.findById.mockResolvedValue(checkedInBooking);
      bookingsRepo.findRoomType.mockResolvedValue({ id: 'room-1', count: 1, outOfOrderCount: 0, isPaused: false, hourlyRatePaise: 80000, fulldayRatePaise: 500000 });
      prisma.booking.findMany.mockResolvedValueOnce([
        { checkInAt: new Date('2026-06-13T18:30:00.000Z'), checkOutAt: new Date('2026-06-13T21:30:00.000Z'), blockedUntil: new Date('2026-06-13T22:00:00.000Z'), status: 'confirmed' },
      ] as never);
      const q = await service.extendQuote('booking-1', 2);
      expect(q.available).toBe(false);
    });
  });

  describe('flag / unflag', () => {
    it('flags a booking and logs the action', async () => {
      const booking = buildBooking();
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.update.mockResolvedValue({ ...booking, isFlagged: true, flagType: 'suspicious' });

      await service.flag('booking-1', 'admin-1', { flagType: 'suspicious', flagNotes: 'Multiple bookings same card' });

      expect(bookingsRepo.update).toHaveBeenCalledWith('booking-1', {
        isFlagged: true,
        flagType: 'suspicious',
        flagNotes: 'Multiple bookings same card',
      });
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.BOOKING_FLAGGED,
        expect.objectContaining({ flagType: 'suspicious' }),
      );
    });

    it('throws ConflictException when unflagging a booking that is not flagged', async () => {
      bookingsRepo.findById.mockResolvedValue(buildBooking({ isFlagged: false }));

      await expect(service.unflag('booking-1', 'admin-1')).rejects.toThrow(ConflictException);
    });

    it('unflags a flagged booking', async () => {
      const booking = buildBooking({ isFlagged: true, flagType: 'suspicious', flagNotes: 'note' });
      bookingsRepo.findById.mockResolvedValue(booking);
      bookingsRepo.update.mockResolvedValue({ ...booking, isFlagged: false, flagType: null, flagNotes: null });

      await service.unflag('booking-1', 'admin-1');

      expect(bookingsRepo.update).toHaveBeenCalledWith('booking-1', {
        isFlagged: false,
        flagType: null,
        flagNotes: null,
      });
    });
  });
});
