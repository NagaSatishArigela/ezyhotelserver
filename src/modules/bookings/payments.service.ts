import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Booking,
  BookingPolicy,
  BookingSource,
  BookingStatus,
  ExtensionActor,
  GstLiability,
  LedgerAccount,
  LedgerDirection,
  Payment,
  PaymentGatewayStatus,
  PaymentStatus,
  Property,
  RoomType,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { DOMAIN_EVENTS } from '../../common/events/domain-events';
import { BookingOwner, ownerUserId, ownsBooking } from './booking-owner';
import { TypedEventEmitter } from '../../common/events/typed-event-emitter.service';
import { PrismaService } from '../database/prisma.service';
import {
  PAYMENT_GATEWAY,
  PaymentGateway,
} from '../finance/gateway/payment-gateway.interface';
import { SandboxPaymentGateway } from '../finance/gateway/sandbox-payment-gateway';
import { LedgerLeg, LedgerService } from '../finance/ledger.service';
import { RedisService } from '../redis/redis.service';
import {
  BookingConflictError,
  BookingsRepository,
  SlotUnavailableError,
  StaleBookingError,
  blockedIntervals,
} from './bookings.repository';
import { peakConcurrent, sellableRooms } from './capacity';
import { VerifyExtensionDto } from './dto/extend-booking.dto';
import { alreadyChargedBase, extensionRates } from './extension-pricing';
import { VerifyPaymentDto } from './dto/verify-payment.dto';
import { ExtensionQuote, HOURS_PER_DAY, PricingError } from './pricing/pricing';
import { PricingConfig, PricingService } from './pricing/pricing.service';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** Extensions are allowed before check-in and while in house. */
const EXTENDABLE_STATUSES: BookingStatus[] = [BookingStatus.confirmed, BookingStatus.checked_in];
/** How long an unpaid extension order stays valid. */
const EXTENSION_ORDER_TTL_SECONDS = 30 * 60;
const EXTENSION_ORDER_KEY = (orderId: string) => `booking-ext-order:${orderId}`;

interface ExtensionIntent {
  bookingId: string;
  hours: number;
  totalPaise: number;
}

/** What a guest sees for extra hours: never the platform's commission. */
export interface ExtensionQuoteView extends Omit<ExtensionQuote, 'commissionPaise'> {
  bookingId: string;
  currentCheckOutAt: string;
  newCheckOutAt: string;
  available: boolean;
}

interface PricedExtension {
  quote: ExtensionQuote;
  newCheckOutAt: Date;
  newBlockedUntil: Date;
}

/**
 * Ledger legs for money the guest paid online: guest pays total (base + GST);
 * the platform carves its commission out of the base, the owner is owed the
 * remainder, GST is a pass-through liability. Zero-amount legs are dropped.
 */
export function onlineCaptureLegs(
  totalPaise: number,
  basePaise: number,
  commissionPaise: number,
  gstPaise: number,
  memoPrefix = '',
  taxes: { liability: GstLiability | null; tcsPaise?: number; commissionGstPaise?: number } = { liability: null },
): LedgerLeg[] {
  // GST rules (gst-rules.ts): a registered hotel pays its guests' GST, so
  // EzyHotels owes that GST to the hotel; otherwise EzyHotels pays it (9(5)).
  const gstToHotel = taxes.liability === GstLiability.hotel;
  const tcs = taxes.tcsPaise ?? 0;
  const commissionGst = taxes.commissionGstPaise ?? 0;
  return [
    { account: LedgerAccount.guest_clearing, direction: LedgerDirection.debit, amountPaise: totalPaise, memo: `${memoPrefix}Guest payment captured` },
    { account: LedgerAccount.owner_payable, direction: LedgerDirection.credit, amountPaise: basePaise - commissionPaise, memo: `${memoPrefix}Owner earnings (base − commission)` },
    { account: LedgerAccount.platform_commission, direction: LedgerDirection.credit, amountPaise: commissionPaise, memo: `${memoPrefix}Platform commission` },
    gstToHotel
      ? { account: LedgerAccount.owner_payable, direction: LedgerDirection.credit, amountPaise: gstPaise, memo: `${memoPrefix}GST collected for the hotel to pay` }
      : { account: LedgerAccount.gst_payable, direction: LedgerDirection.credit, amountPaise: gstPaise, memo: taxes.liability ? `${memoPrefix}GST payable by EzyHotels (section 9(5))` : `${memoPrefix}GST collected` },
    { account: LedgerAccount.owner_payable, direction: LedgerDirection.debit, amountPaise: commissionGst, memo: `${memoPrefix}GST on commission, charged to the hotel` },
    { account: LedgerAccount.gst_payable, direction: LedgerDirection.credit, amountPaise: commissionGst, memo: `${memoPrefix}GST on commission` },
    { account: LedgerAccount.owner_payable, direction: LedgerDirection.debit, amountPaise: tcs, memo: `${memoPrefix}TCS withheld (section 52)` },
    { account: LedgerAccount.tcs_payable, direction: LedgerDirection.credit, amountPaise: tcs, memo: `${memoPrefix}TCS (section 52)` },
  ].filter((l) => l.amountPaise > 0);
}

/**
 * Real payment flow (Layer C), replacing the client-trusted confirm:
 *   1. createOrder  — server mints a gateway order, persists a Payment(created)
 *   2. [checkout]   — guest pays; gateway returns {paymentId, signature}
 *   3. verifyAndCapture — server verifies the signature, then ATOMICALLY flips
 *      the booking to confirmed, marks the Payment captured, and posts the
 *      double-entry ledger. A forged payment cannot pass step 3.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: BookingsRepository,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly ledger: LedgerService,
    private readonly events: TypedEventEmitter,
    private readonly pricing: PricingService,
    private readonly redis: RedisService,
  ) {}

  private async getPayableBooking(bookingId: string, owner: BookingOwner): Promise<Booking> {
    const booking = await this.repo.findById(bookingId);
    if (!booking || !ownsBooking(booking, owner)) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status !== BookingStatus.pending_payment) {
      throw new ConflictException('This booking is not awaiting payment.');
    }
    return booking;
  }

  /** Step 1 — create a gateway order for the booking's total. */
  async createOrder(bookingId: string, owner: BookingOwner) {
    const booking = await this.getPayableBooking(bookingId, owner);

    const order = await this.gateway.createOrder({
      amountPaise: booking.totalAmountPaise,
      receipt: booking.bookingRef,
      notes: { bookingId: booking.id },
    });

    await this.prisma.payment.create({
      data: {
        bookingId: booking.id,
        provider: order.provider,
        gatewayOrderId: order.orderId,
        amountPaise: order.amountPaise,
        status: PaymentGatewayStatus.created,
      },
    });

    return {
      bookingId: booking.id,
      bookingRef: booking.bookingRef,
      provider: order.provider,
      orderId: order.orderId,
      amountPaise: order.amountPaise,
      keyId: order.keyId,
    };
  }

  /**
   * Sandbox-only helper that stands in for the hosted checkout widget: returns a
   * valid {paymentId, signature} for an order so the demo/e2e can complete a
   * payment without a real gateway. Rejected outside sandbox.
   */
  async simulateCheckout(bookingId: string, owner: BookingOwner, orderId: string) {
    if (!(this.gateway instanceof SandboxPaymentGateway)) {
      throw new BadRequestException('Checkout simulation is only available in sandbox mode.');
    }
    const booking = await this.getPayableBooking(bookingId, owner);
    const payment = await this.prisma.payment.findUnique({ where: { gatewayOrderId: orderId } });
    if (!payment || payment.bookingId !== booking.id) {
      throw new NotFoundException('Payment order not found for this booking.');
    }
    return this.gateway.simulateCheckout(orderId);
  }

  /** Step 3 — verify signature, then atomically capture + confirm + post ledger. */
  async verifyAndCapture(bookingId: string, owner: BookingOwner, dto: VerifyPaymentDto): Promise<Booking> {
    const booking = await this.getPayableBooking(bookingId, owner);

    const payment = await this.prisma.payment.findUnique({ where: { gatewayOrderId: dto.orderId } });
    if (!payment || payment.bookingId !== booking.id) {
      throw new NotFoundException('Payment order not found for this booking.');
    }
    if (payment.status === PaymentGatewayStatus.captured) {
      throw new ConflictException('This payment was already captured.');
    }

    const valid = this.gateway.verifyPaymentSignature({
      orderId: dto.orderId,
      paymentId: dto.paymentId,
      signature: dto.signature,
    });
    if (!valid) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: PaymentGatewayStatus.failed, failureReason: 'Invalid payment signature' },
      });
      this.events.emit(DOMAIN_EVENTS.PAYMENT_FAILED, {
        bookingId: booking.id,
        paymentId: dto.paymentId,
        reason: 'Invalid payment signature',
      });
      throw new BadRequestException('Payment verification failed.');
    }

    const qrCode = randomBytes(16).toString('hex');

    // Ledger legs: guest pays total (base + GST); the platform carves its
    // commission out of the base, owner is owed the remainder, GST is a
    // pass-through liability. Zero-amount legs (e.g. 0 commission on legacy
    // bookings) are dropped — the set still balances.
    const legs = onlineCaptureLegs(
      booking.totalAmountPaise,
      booking.baseAmountPaise,
      booking.platformFeePaise,
      booking.gstAmountPaise,
      '',
      { liability: booking.gstLiability, tcsPaise: booking.tcsPaise, commissionGstPaise: booking.commissionGstPaise },
    );

    const captured = await this.prisma.$transaction(async (tx) => {
      const upd = await tx.booking.updateMany({
        where: { id: booking.id, status: BookingStatus.pending_payment },
        data: {
          status: BookingStatus.confirmed,
          paymentStatus: PaymentStatus.success,
          paymentRef: dto.paymentId,
          qrCode,
        },
      });
      if (upd.count === 0) {
        throw new ConflictException('This booking is no longer awaiting payment.');
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentGatewayStatus.captured,
          gatewayPaymentId: dto.paymentId,
          signature: dto.signature,
          capturedAt: new Date(),
        },
      });

      await this.ledger.post(
        { txnRef: `CAP-${booking.bookingRef}`, refType: 'booking', refId: booking.id, legs },
        tx,
      );

      return tx.booking.findUnique({ where: { id: booking.id } });
    });

    const confirmed = captured as Booking;

    this.events.emit(DOMAIN_EVENTS.PAYMENT_CAPTURED, {
      bookingId: confirmed.id,
      paymentId: dto.paymentId,
      amountPaise: confirmed.totalAmountPaise,
    });
    this.events.emit(DOMAIN_EVENTS.BOOKING_CONFIRMED, {
      bookingId: confirmed.id,
      bookingRef: confirmed.bookingRef,
      hotelId: confirmed.propertyId,
      ownerId: confirmed.ownerId,
      roomId: confirmed.roomTypeId,
      guestUserId: confirmed.guestId,
      bookingType: confirmed.bookingType,
      checkIn: confirmed.checkInAt.toISOString(),
      checkOut: confirmed.checkOutAt.toISOString(),
      amountPaise: confirmed.totalAmountPaise,
    });

    return confirmed;
  }
  // ─── Guest extension (M11): quote → gateway order → verify + capture ─────

  /** POST /bookings/:id/extend/quote */
  async quoteExtension(bookingId: string, owner: BookingOwner, hours: number): Promise<ExtensionQuoteView> {
    const { booking, property, roomType } = await this.loadExtendable(bookingId, owner);
    const cfg = await this.pricing.configFor(property);
    const priced = this.priceExtension(cfg, booking, property, roomType, hours, await alreadyChargedBase(this.prisma, booking));
    const available = await this.isExtensionFree(booking, roomType, priced.newBlockedUntil);
    return this.toQuoteView(booking, priced, available);
  }

  /**
   * POST /bookings/:id/extend/order — gateway order for the extra hours. An
   * extension that costs nothing (the full-day cap is already reached) is
   * applied at once and needs no payment.
   */
  async createExtensionOrder(bookingId: string, owner: BookingOwner, hours: number) {
    const { booking, property, roomType } = await this.loadExtendable(bookingId, owner);
    const cfg = await this.pricing.configFor(property);
    const priced = this.priceExtension(cfg, booking, property, roomType, hours, await alreadyChargedBase(this.prisma, booking));
    const available = await this.isExtensionFree(booking, roomType, priced.newBlockedUntil);
    if (!available) {
      throw new ConflictException('The room is not free for those extra hours. Please try fewer hours.');
    }

    if (priced.quote.totalPaise === 0) {
      const applied = await this.applyGuestExtension(booking, roomType, priced, owner, null, null);
      return {
        bookingId: booking.id,
        bookingRef: booking.bookingRef,
        requiresPayment: false,
        applied: true,
        quote: this.toQuoteView(booking, priced, true),
        booking: applied,
      };
    }

    const order = await this.gateway.createOrder({
      amountPaise: priced.quote.totalPaise,
      receipt: `${booking.bookingRef}-EXT`,
      notes: { bookingId: booking.id, kind: 'extension', hours: String(hours) },
    });

    await this.prisma.payment.create({
      data: {
        bookingId: booking.id,
        provider: order.provider,
        gatewayOrderId: order.orderId,
        amountPaise: order.amountPaise,
        status: PaymentGatewayStatus.created,
      },
    });

    const intent: ExtensionIntent = { bookingId: booking.id, hours, totalPaise: priced.quote.totalPaise };
    await this.redis.client.set(
      EXTENSION_ORDER_KEY(order.orderId),
      JSON.stringify(intent),
      'EX',
      EXTENSION_ORDER_TTL_SECONDS,
    );

    return {
      bookingId: booking.id,
      bookingRef: booking.bookingRef,
      requiresPayment: true,
      applied: false,
      provider: order.provider,
      orderId: order.orderId,
      amountPaise: order.amountPaise,
      keyId: order.keyId,
      quote: this.toQuoteView(booking, priced, true),
    };
  }

  /** Sandbox-only: sign an extension order like the hosted checkout would. */
  async simulateExtensionCheckout(bookingId: string, owner: BookingOwner, orderId: string) {
    if (!(this.gateway instanceof SandboxPaymentGateway)) {
      throw new BadRequestException('Checkout simulation is only available in sandbox mode.');
    }
    await this.loadExtendable(bookingId, owner);
    const payment = await this.prisma.payment.findUnique({ where: { gatewayOrderId: orderId } });
    if (!payment || payment.bookingId !== bookingId) {
      throw new NotFoundException('Payment order not found for this booking.');
    }
    return this.gateway.simulateCheckout(orderId);
  }

  /**
   * POST /bookings/:id/extend/verify — verify the signature, re-price, re-check
   * the room for the added hours, then atomically move the check-out, record
   * the BookingExtension, capture the Payment and post the ledger.
   */
  async verifyExtension(bookingId: string, owner: BookingOwner, dto: VerifyExtensionDto): Promise<Booking> {
    const { booking, property, roomType } = await this.loadExtendable(bookingId, owner);

    const payment = await this.prisma.payment.findUnique({ where: { gatewayOrderId: dto.orderId } });
    if (!payment || payment.bookingId !== booking.id) {
      throw new NotFoundException('Payment order not found for this booking.');
    }
    if (payment.status === PaymentGatewayStatus.captured) {
      throw new ConflictException('This payment was already captured.');
    }
    if (payment.status !== PaymentGatewayStatus.created) {
      throw new ConflictException('This payment order can no longer be used. Please start the extension again.');
    }

    const intent = await this.readIntent(dto.orderId);
    const hours = intent?.hours ?? dto.hours;
    if (hours == null) {
      throw new ConflictException('This extension order has expired. Please start the extension again.');
    }
    if (intent && intent.bookingId !== booking.id) {
      throw new NotFoundException('Payment order not found for this booking.');
    }

    const valid = this.gateway.verifyPaymentSignature({
      orderId: dto.orderId,
      paymentId: dto.paymentId,
      signature: dto.signature,
    });
    if (!valid) {
      await this.failPayment(payment, 'Invalid payment signature');
      this.events.emit(DOMAIN_EVENTS.PAYMENT_FAILED, {
        bookingId: booking.id,
        paymentId: dto.paymentId,
        reason: 'Invalid payment signature',
      });
      throw new BadRequestException('Payment verification failed.');
    }

    const cfg = await this.pricing.configFor(property);
    const priced = this.priceExtension(cfg, booking, property, roomType, hours, await alreadyChargedBase(this.prisma, booking));
    if (priced.quote.totalPaise !== payment.amountPaise) {
      // TODO(gateway refund): money was captured by the gateway; refund it once a live gateway exists.
      await this.failPayment(payment, 'Extension price changed before payment was verified; refund due');
      throw new ConflictException('The price for these hours changed. Your payment will be refunded; please try again.');
    }

    let updated: Booking;
    try {
      updated = await this.applyGuestExtension(booking, roomType, priced, owner, payment, dto);
    } catch (err) {
      if (err instanceof SlotUnavailableError) {
        // TODO(gateway refund): same as above.
        await this.failPayment(payment, 'Room no longer free for the extension; refund due');
        throw new ConflictException('The room was just booked for those hours. Your payment will be refunded.');
      }
      throw err;
    }

    await this.redis.client.del(EXTENSION_ORDER_KEY(dto.orderId));

    this.events.emit(DOMAIN_EVENTS.PAYMENT_CAPTURED, {
      bookingId: updated.id,
      paymentId: dto.paymentId,
      amountPaise: payment.amountPaise,
    });

    return updated;
  }

  // ─── extension helpers ────────────────────────────────────────────────────

  private async loadExtendable(
    bookingId: string,
    owner: BookingOwner,
  ): Promise<{ booking: Booking; property: Property; roomType: RoomType }> {
    const booking = await this.repo.findById(bookingId);
    if (!booking || !ownsBooking(booking, owner)) {
      throw new NotFoundException('Booking not found');
    }
    if (!EXTENDABLE_STATUSES.includes(booking.status)) {
      throw new ConflictException('This booking cannot be extended now.');
    }
    const [property, roomType] = await Promise.all([
      this.repo.findProperty(booking.propertyId),
      this.repo.findRoomType(booking.roomTypeId),
    ]);
    if (!property || !roomType) throw new NotFoundException('Booking not found');
    return { booking, property, roomType };
  }

  /**
   * Price for the extra hours: price(new total) − alreadyChargedBase (app +
   * desk + admin, cap applied), at the booking's snapshot rates.
   */
  private priceExtension(
    cfg: PricingConfig,
    booking: Booking,
    property: Property,
    roomType: RoomType,
    hours: number,
    alreadyChargedPaise: number,
  ): PricedExtension {
    const newTotal = booking.durationHours + hours;
    const maxHours = cfg.maxStayDays * HOURS_PER_DAY;
    if (newTotal > maxHours) {
      throw new BadRequestException(`The longest stay is ${cfg.maxStayDays} days (${maxHours} hours).`);
    }
    if (property.bookingPolicy === BookingPolicy.hourly && newTotal >= HOURS_PER_DAY) {
      throw new BadRequestException('This property only accepts stays shorter than 24 hours.');
    }
    if (property.bookingPolicy === BookingPolicy.fullday && newTotal % HOURS_PER_DAY !== 0) {
      throw new BadRequestException('This property only accepts whole days (24, 48, 72… hours).');
    }
    let quote: ExtensionQuote;
    try {
      quote = this.pricing.extensionWith(
        cfg,
        extensionRates(booking, roomType),
        booking.durationHours,
        hours,
        alreadyChargedPaise,
        Number(booking.gstRatePct),
        { walkIn: booking.source === BookingSource.walk_in },
      );
    } catch (err) {
      if (err instanceof PricingError) throw new BadRequestException(err.message);
      throw err;
    }
    const newCheckOutAt = new Date(booking.checkOutAt.getTime() + hours * HOUR_MS);
    const newBlockedUntil = new Date(newCheckOutAt.getTime() + property.cleaningBufferMinutes * MINUTE_MS);
    return { quote, newCheckOutAt, newBlockedUntil };
  }

  /** Is a room free for the added window [old check-out, new blockedUntil), excluding this booking? */
  private async isExtensionFree(booking: Booking, roomType: RoomType, newBlockedUntil: Date): Promise<boolean> {
    const intervals = await blockedIntervals(
      this.prisma,
      roomType.id,
      booking.checkOutAt,
      newBlockedUntil,
      booking.id,
    );
    return peakConcurrent(intervals, booking.checkOutAt, newBlockedUntil) < sellableRooms(roomType);
  }

  private async applyGuestExtension(
    booking: Booking,
    roomType: RoomType,
    priced: PricedExtension,
    owner: BookingOwner,
    payment: Payment | null,
    capture: VerifyExtensionDto | null,
  ): Promise<Booking> {
    const q = priced.quote;
    const newHours = q.newTotalHours;
    const fullDays = Math.floor(newHours / HOURS_PER_DAY);
    const paid = payment && capture ? { payment, capture } : null;
    let result: { booking: Booking };
    try {
      result = await this.repo.extendWithCapacityCheck({
        bookingId: booking.id,
        roomTypeId: roomType.id,
        sellable: sellableRooms(roomType),
        expectedCheckOutAt: booking.checkOutAt,
        fromStatuses: EXTENDABLE_STATUSES,
        windowStart: booking.checkOutAt,
        newBlockedUntil: priced.newBlockedUntil,
        bookingUpdate: {
          checkOutAt: priced.newCheckOutAt,
          blockedUntil: priced.newBlockedUntil,
          durationHours: newHours,
          fullDays,
          extraHours: newHours % HOURS_PER_DAY,
          // Money columns hold what was actually collected (payouts read them).
          baseAmountPaise: booking.baseAmountPaise + q.amountPaise,
          gstAmountPaise: booking.gstAmountPaise + q.gstPaise,
          platformFeePaise: booking.platformFeePaise + q.commissionPaise,
          totalAmountPaise: booking.totalAmountPaise + q.totalPaise,
          extensionAmountPaise: (booking.extensionAmountPaise ?? 0) + q.totalPaise,
        },
        extension: {
          oldCheckOutAt: booking.checkOutAt,
          newCheckOutAt: priced.newCheckOutAt,
          hoursAdded: q.hoursAdded,
          amountPaise: q.amountPaise,
          gstPaise: q.gstPaise,
          platformFeePaise: q.commissionPaise,
          actor: ExtensionActor.guest,
          actorUserId: ownerUserId(owner),
          paymentRef: capture?.paymentId ?? null,
          reason: q.totalPaise === 0 ? 'Within the full-day cap: no charge' : null,
        },
        afterWrite:
          paid
            ? async (tx, extension) => {
                await tx.payment.update({
                  where: { id: paid.payment.id },
                  data: {
                    status: PaymentGatewayStatus.captured,
                    gatewayPaymentId: paid.capture.paymentId,
                    signature: paid.capture.signature,
                    capturedAt: new Date(),
                  },
                });
                // The extension's GST follows the booking's (no TCS or commission GST on extensions yet).
                const legs = onlineCaptureLegs(q.totalPaise, q.amountPaise, q.commissionPaise, q.gstPaise, 'Extension: ', { liability: booking.gstLiability });
                if (legs.length >= 2) {
                  await this.ledger.post(
                    {
                      txnRef: `EXT-${booking.bookingRef}-${extension.id.slice(0, 8)}`,
                      refType: 'booking',
                      refId: booking.id,
                      legs,
                    },
                    tx,
                  );
                }
              }
            : undefined,
      });
    } catch (err) {
      if (err instanceof StaleBookingError || err instanceof BookingConflictError) {
        throw new ConflictException('This booking was just updated. Please refresh and try again.');
      }
      throw err;
    }

    const updated = result.booking;
    this.events.emit(DOMAIN_EVENTS.BOOKING_EXTENDED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      guestUserId: updated.guestId,
      newCheckOutAt: updated.checkOutAt.toISOString(),
      extensionAmountPaise: q.totalPaise,
    });
    return updated;
  }

  private toQuoteView(booking: Booking, priced: PricedExtension, available: boolean): ExtensionQuoteView {
    const q = priced.quote;
    return {
      hoursAdded: q.hoursAdded,
      newTotalHours: q.newTotalHours,
      amountPaise: q.amountPaise,
      gstRatePct: q.gstRatePct,
      gstPaise: q.gstPaise,
      totalPaise: q.totalPaise,
      capApplied: q.capApplied,
      bookingId: booking.id,
      currentCheckOutAt: booking.checkOutAt.toISOString(),
      newCheckOutAt: priced.newCheckOutAt.toISOString(),
      available,
    };
  }

  private async readIntent(orderId: string): Promise<ExtensionIntent | null> {
    const raw = await this.redis.client.get(EXTENSION_ORDER_KEY(orderId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ExtensionIntent>;
      if (typeof parsed.bookingId !== 'string' || !Number.isInteger(parsed.hours)) return null;
      return parsed as ExtensionIntent;
    } catch {
      return null;
    }
  }

  private async failPayment(payment: Payment, reason: string): Promise<void> {
    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { status: PaymentGatewayStatus.failed, failureReason: reason },
    });
  }
}
