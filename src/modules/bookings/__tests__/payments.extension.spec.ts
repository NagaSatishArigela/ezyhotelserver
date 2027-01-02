import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  Booking,
  BookingStatus,
  BookingType,
  LedgerAccount,
  LedgerDirection,
  PaymentGatewayStatus,
  PaymentStatus,
} from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { DOMAIN_EVENTS } from '../../../common/events/domain-events';
import { SandboxPaymentGateway } from '../../finance/gateway/sandbox-payment-gateway';
import { BookingsRepository, SlotUnavailableError } from '../bookings.repository';
import { PaymentsService } from '../payments.service';
import { PricingService } from '../pricing/pricing.service';

const now = new Date('2026-06-13T12:00:00.000Z');

function buildBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: 'booking-1',
    bookingRef: 'PPH-B-00001',
    propertyId: 'prop-1',
    roomTypeId: 'room-1',
    ownerId: 'owner-1',
    guestId: 'guest-1',
    source: 'app',
    bookingType: BookingType.hourly,
    checkInAt: new Date('2026-06-13T15:00:00.000Z'),
    checkOutAt: new Date('2026-06-13T18:00:00.000Z'),
    blockedUntil: new Date('2026-06-13T18:30:00.000Z'),
    durationHours: 3,
    fullDays: 0,
    extraHours: 3,
    gstRatePct: new Decimal('5.00'),
    guestCount: 2,
    baseAmountPaise: 240000,
    gstAmountPaise: 12000,
    platformFeePaise: 36000,
    totalAmountPaise: 252000,
    extensionAmountPaise: null,
    status: BookingStatus.checked_in,
    paymentStatus: PaymentStatus.success,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Booking;
}

describe('PaymentsService guest extension', () => {
  const settings = {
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
    payment: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    bookingExtension: { aggregate: jest.fn() },
  };
  const repo = {
    findById: jest.fn(),
    findProperty: jest.fn(),
    findRoomType: jest.fn(),
    extendWithCapacityCheck: jest.fn(),
  };
  const ledger = { post: jest.fn() };
  const events = { emit: jest.fn(), on: jest.fn() };
  const redisClient = { set: jest.fn(), get: jest.fn(), del: jest.fn() };
  const gateway = new SandboxPaymentGateway('test-secret');

  let service: PaymentsService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.platformSettings.upsert.mockResolvedValue(settings);
    prisma.booking.findMany.mockResolvedValue([]);
    prisma.bookingExtension.aggregate.mockResolvedValue({ _sum: { amountPaise: null } });
    repo.findById.mockResolvedValue(buildBooking());
    repo.findProperty.mockResolvedValue({ id: 'prop-1', bookingPolicy: 'both', cleaningBufferMinutes: 30 });
    repo.findRoomType.mockResolvedValue({
      id: 'room-1',
      count: 1,
      outOfOrderCount: 0,
      isPaused: false,
      hourlyRatePaise: 80000,
      fulldayRatePaise: 500000,
    });
    service = new PaymentsService(
      prisma as never,
      repo as unknown as BookingsRepository,
      gateway,
      ledger as never,
      events as never,
      new PricingService(prisma as never),
      { client: redisClient } as never,
    );
  });

  describe('quoteExtension', () => {
    it('prices the extra hours against what was already charged and checks the room', async () => {
      const q = await service.quoteExtension('booking-1', 'guest-1', 2);
      expect(q).toMatchObject({
        hoursAdded: 2,
        newTotalHours: 5,
        amountPaise: 160000,
        gstRatePct: 5,
        gstPaise: 8000,
        totalPaise: 168000,
        newCheckOutAt: '2026-06-13T20:00:00.000Z',
        available: true,
      });
      // Added window [old check-out, new check-out + 30-min buffer), booking itself excluded.
      expect(prisma.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            roomTypeId: 'room-1',
            checkInAt: { lt: new Date('2026-06-13T20:30:00.000Z') },
            OR: [{ blockedUntil: { gt: new Date('2026-06-13T18:00:00.000Z') } }, { status: 'checked_in' }],
            id: { not: 'booking-1' },
          }),
        }),
      );
    });

    it('reports unavailable when the next guest needs the room', async () => {
      prisma.booking.findMany.mockResolvedValue([
        { checkInAt: new Date('2026-06-13T19:00:00.000Z'), blockedUntil: new Date('2026-06-13T22:30:00.000Z') },
      ]);
      const q = await service.quoteExtension('booking-1', 'guest-1', 2);
      expect(q.available).toBe(false);
    });

    it("never shows the guest the platform's commission", async () => {
      const q = await service.quoteExtension('booking-1', 'guest-1', 2);
      expect(q).not.toHaveProperty('commissionPaise');
    });

    it('refuses stays past the longest stay and bookings of other guests', async () => {
      await expect(service.quoteExtension('booking-1', 'guest-1', 166)).rejects.toThrow(BadRequestException);
      await expect(service.quoteExtension('booking-1', 'someone-else', 1)).rejects.toThrow(NotFoundException);
    });

    it('counts hours already paid at the hotel desk (desk money is not in baseAmountPaise)', async () => {
      // 3 h app stay (₹2,400) extended at the desk by 2 h (₹1,600 held by the hotel).
      repo.findById.mockResolvedValue(buildBooking({ durationHours: 5, checkOutAt: new Date('2026-06-13T20:00:00.000Z') }));
      prisma.bookingExtension.aggregate.mockResolvedValue({ _sum: { amountPaise: 160000 } });
      const q = await service.quoteExtension('booking-1', 'guest-1', 2);
      // 7 h → capped at the ₹5,000 day price; ₹4,000 already paid → ₹1,000 more.
      expect(q).toMatchObject({ newTotalHours: 7, amountPaise: 100000, capApplied: true });
      expect(prisma.bookingExtension.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { bookingId: 'booking-1', actor: { in: ['desk', 'admin'] } } }),
      );
    });

    it('prices extra hours at the rates saved on the booking, not the room’s current rates', async () => {
      // Owner raised the room to ₹1,500/h after the booking; the snapshot still says ₹800/h.
      repo.findRoomType.mockResolvedValue({ id: 'room-1', count: 1, outOfOrderCount: 0, isPaused: false, hourlyRatePaise: 150000, fulldayRatePaise: 900000 });
      repo.findById.mockResolvedValue(buildBooking({ pricingSnapshot: { hourlyRatePaise: 80000, fulldayRatePaise: 500000 } } as never));
      const q = await service.quoteExtension('booking-1', 'guest-1', 2);
      expect(q).toMatchObject({ amountPaise: 160000 });
    });

    it('refuses bookings that are finished', async () => {
      repo.findById.mockResolvedValue(buildBooking({ status: BookingStatus.completed }));
      await expect(service.quoteExtension('booking-1', 'guest-1', 1)).rejects.toThrow(ConflictException);
    });
  });

  describe('createExtensionOrder', () => {
    it('creates a gateway order for the extension total and remembers the hours', async () => {
      const r = await service.createExtensionOrder('booking-1', 'guest-1', 2);
      expect(r).toMatchObject({ requiresPayment: true, amountPaise: 168000 });
      expect(prisma.payment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ bookingId: 'booking-1', amountPaise: 168000, status: PaymentGatewayStatus.created }),
      });
      expect(redisClient.set).toHaveBeenCalledWith(
        `booking-ext-order:${(r as { orderId: string }).orderId}`,
        JSON.stringify({ bookingId: 'booking-1', hours: 2, totalPaise: 168000 }),
        'EX',
        1800,
      );
    });

    it('409s when the room is not free for the extra hours', async () => {
      prisma.booking.findMany.mockResolvedValue([
        { checkInAt: new Date('2026-06-13T19:00:00.000Z'), blockedUntil: new Date('2026-06-13T22:30:00.000Z') },
      ]);
      await expect(service.createExtensionOrder('booking-1', 'guest-1', 2)).rejects.toThrow(ConflictException);
      expect(prisma.payment.create).not.toHaveBeenCalled();
    });

    it('applies an extension inside the full-day cap at once, with no payment or ledger', async () => {
      repo.findById.mockResolvedValue(buildBooking({ durationHours: 8, baseAmountPaise: 500000 }));
      repo.extendWithCapacityCheck.mockResolvedValue({ booking: buildBooking(), extension: { id: 'ext-1' } });

      const r = await service.createExtensionOrder('booking-1', 'guest-1', 2);

      expect(r).toMatchObject({ requiresPayment: false, applied: true });
      expect(prisma.payment.create).not.toHaveBeenCalled();
      const args = repo.extendWithCapacityCheck.mock.calls[0][0];
      expect(args.afterWrite).toBeUndefined();
      expect(args.extension).toMatchObject({ amountPaise: 0, actor: 'guest', paymentRef: null });
    });
  });

  describe('verifyExtension', () => {
    const orderId = 'order_sbx_test';
    const paymentRow = {
      id: 'pay-1',
      bookingId: 'booking-1',
      gatewayOrderId: orderId,
      amountPaise: 168000,
      status: PaymentGatewayStatus.created,
    };

    beforeEach(() => {
      prisma.payment.findUnique.mockResolvedValue(paymentRow);
      redisClient.get.mockResolvedValue(JSON.stringify({ bookingId: 'booking-1', hours: 2, totalPaise: 168000 }));
    });

    it('verifies, extends, captures the payment and posts balanced ledger legs in one transaction', async () => {
      const { paymentId, signature } = gateway.simulateCheckout(orderId);
      const tx = { payment: { update: jest.fn() } };
      repo.extendWithCapacityCheck.mockImplementation(async (args: { afterWrite?: (t: unknown, e: unknown) => Promise<void> }) => {
        await args.afterWrite?.(tx, { id: 'ext-12345678-aaaa' });
        return { booking: buildBooking({ durationHours: 5, checkOutAt: new Date('2026-06-13T20:00:00.000Z') }), extension: {} };
      });

      await service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId, signature });

      const args = repo.extendWithCapacityCheck.mock.calls[0][0];
      expect(args.bookingUpdate).toMatchObject({
        checkOutAt: new Date('2026-06-13T20:00:00.000Z'),
        blockedUntil: new Date('2026-06-13T20:30:00.000Z'),
        durationHours: 5,
        baseAmountPaise: 400000,
        gstAmountPaise: 20000,
        platformFeePaise: 60000,
        totalAmountPaise: 420000,
        extensionAmountPaise: 168000,
      });
      expect(args.extension).toMatchObject({ hoursAdded: 2, amountPaise: 160000, gstPaise: 8000, platformFeePaise: 24000, paymentRef: paymentId });
      expect(tx.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'pay-1' }, data: expect.objectContaining({ status: PaymentGatewayStatus.captured }) }),
      );

      const [txn] = ledger.post.mock.calls[0];
      expect(txn).toMatchObject({ txnRef: 'EXT-PPH-B-00001-ext-1234', refType: 'booking', refId: 'booking-1' });
      const legs = txn.legs as Array<{ account: LedgerAccount; direction: LedgerDirection; amountPaise: number }>;
      const debit = legs.filter((l) => l.direction === LedgerDirection.debit).reduce((a, l) => a + l.amountPaise, 0);
      const credit = legs.filter((l) => l.direction === LedgerDirection.credit).reduce((a, l) => a + l.amountPaise, 0);
      expect(debit).toBe(168000);
      expect(credit).toBe(168000);
      expect(legs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ account: LedgerAccount.guest_clearing, amountPaise: 168000 }),
          expect.objectContaining({ account: LedgerAccount.owner_payable, amountPaise: 136000 }),
          expect.objectContaining({ account: LedgerAccount.platform_commission, amountPaise: 24000 }),
          expect.objectContaining({ account: LedgerAccount.gst_payable, amountPaise: 8000 }),
        ]),
      );
      expect(redisClient.del).toHaveBeenCalledWith(`booking-ext-order:${orderId}`);
      expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.BOOKING_EXTENDED, expect.objectContaining({ extensionAmountPaise: 168000 }));
    });

    it('rejects a forged signature and marks the payment failed', async () => {
      await expect(
        service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId: 'pay_x', signature: 'bad' }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: PaymentGatewayStatus.failed }) }),
      );
      expect(repo.extendWithCapacityCheck).not.toHaveBeenCalled();
    });

    it('refuses when the re-priced total no longer matches what was paid', async () => {
      prisma.payment.findUnique.mockResolvedValue({ ...paymentRow, amountPaise: 1 });
      const { paymentId, signature } = gateway.simulateCheckout(orderId);
      await expect(service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId, signature })).rejects.toThrow(
        ConflictException,
      );
      expect(repo.extendWithCapacityCheck).not.toHaveBeenCalled();
    });

    it('marks the payment for refund when the room was taken meanwhile', async () => {
      repo.extendWithCapacityCheck.mockRejectedValue(new SlotUnavailableError());
      const { paymentId, signature } = gateway.simulateCheckout(orderId);
      await expect(service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId, signature })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: PaymentGatewayStatus.failed, failureReason: expect.stringContaining('refund due') }),
        }),
      );
    });

    it('falls back to the hours in the request when the order intent expired', async () => {
      redisClient.get.mockResolvedValue(null);
      const { paymentId, signature } = gateway.simulateCheckout(orderId);
      await expect(service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId, signature })).rejects.toThrow(
        'expired',
      );
      repo.extendWithCapacityCheck.mockResolvedValue({ booking: buildBooking(), extension: {} });
      await service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId, signature, hours: 2 });
      expect(repo.extendWithCapacityCheck).toHaveBeenCalled();
    });

    it('refuses an already captured payment', async () => {
      prisma.payment.findUnique.mockResolvedValue({ ...paymentRow, status: PaymentGatewayStatus.captured });
      await expect(
        service.verifyExtension('booking-1', 'guest-1', { orderId, paymentId: 'p', signature: 's' }),
      ).rejects.toThrow(ConflictException);
    });
  });
});
