import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  AnomalyEntityType,
  AnomalySeverity,
  Booking,
  BookingSource,
  BookingStatus,
  BookingType,
  DeskPayment,
  DeskPaymentMethod,
  ExtensionActor,
  FormCStatus,
  GlobalRole,
  LedgerAccount,
  LedgerDirection,
  PaymentStatus,
  Prisma,
  PropertyStatus,
  RoomType,
} from '@prisma/client';
import { DOMAIN_EVENTS } from '../../common/events/domain-events';
import { REFUND_DUE_MEMO, onlineRefundLegs, refundTxnRef } from '../finance/refund-legs';
import { cancelDeniedReason } from './desk-access';
import { TypedEventEmitter } from '../../common/events/typed-event-emitter.service';
import { istTimeLabel } from '../../common/time/ist';
import { PrismaService } from '../database/prisma.service';
import { LedgerLeg, LedgerService } from '../finance/ledger.service';
import {
  ACTIVE_STATUSES,
  BUSY_TRY_AGAIN_MESSAGE,
  BookingConflictError,
  BookingsRepository,
  TransactionBusyError,
  blockedIntervals,
  lockRoomType,
  withLockedTransaction,
} from '../bookings/bookings.repository';
import { longestStayFrom, peakConcurrent, sellableRooms } from '../bookings/capacity';
import { PricingError, Quote } from '../bookings/pricing/pricing';
import { withoutCommission } from '../bookings/pricing/pricing-preview';
import { bookingTaxColumns } from '../finance/booking-tax-columns';
import { bookingTaxes } from '../finance/gst-rules';
import { PricingConfig, PricingService } from '../bookings/pricing/pricing.service';
import { alreadyChargedBase, dueTotal, extensionRates, uncollectedAdminExtensions } from '../bookings/extension-pricing';
import {
  DeskLeg,
  OUT_OF_ORDER_HORIZON_DAYS,
  checkInHistory,
  checkInTimingError,
  checkoutHistory,
  deskSaleLegs,
  earlyCheckoutMessage,
  floorToMinute,
  idRecordedLabel,
  inr,
  maskGuestId,
  maxGuestsAtCheckIn,
  normaliseFormCRef,
  noShowTooEarlyMessage,
  noteError,
  noteLabel,
  NoteCategoryValue,
  outOfOrderError,
  pauseBlockedMessage,
  reasonError,
  reinstateOverbookMessage,
  reversalLegs,
  roomTypeName,
  stayHoursError,
  stayLabel,
  trimRoomNumber,
  validateGuestDetails,
  validateWalkInGuest,
} from './desk-rules';
import { DeskActor, DeskRepository, DeskViewer } from './desk.repository';
import {
  DeskCheckInDto,
  DeskCheckOutDto,
  DeskExtendDto,
  DeskNoteDto,
  DeskOptionalReasonDto,
  DeskPaymentDto,
  DeskWalkInDto,
  OutOfOrderDto,
} from './dto/desk.dto';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Walk-ins: largest party when the room type has no max occupancy set. */
const DEFAULT_WALK_IN_MAX_GUESTS = 4;
const DEFAULT_MIN_BOOKING_HOURS = 3;
const MISUSE_FLAG = 'walk_in_after_app_booking';
const REFRESH_MESSAGE = 'This booking was just updated by someone else. Refresh and try again.';
const BUSY_MESSAGE = 'Another desk action just changed this room type. Try again.';

type AuthUser = { id: string; globalRole: GlobalRole };

function toLedgerLegs(legs: DeskLeg[]): LedgerLeg[] {
  return legs.map((l) => ({
    account: l.account as LedgerAccount,
    direction: l.direction as LedgerDirection,
    amountPaise: l.amountPaise,
    memo: l.memo,
  }));
}

const DESK_METHODS: DeskPaymentMethod[] = [DeskPaymentMethod.cash, DeskPaymentMethod.hotel_upi, DeskPaymentMethod.hotel_card];

function methodLabel(m: DeskPaymentMethod): string {
  return m === DeskPaymentMethod.cash ? 'cash' : m === DeskPaymentMethod.hotel_upi ? 'hotel UPI' : 'hotel card';
}

/**
 * Unique violation of the partial index bookings_property_in_house_room_key
 * (one in-house guest per room number per property, migration m11b).
 */
export function isInHouseRoomClash(err: unknown): boolean {
  const e = err as { code?: string; meta?: unknown; message?: string } | null;
  if (e?.code !== 'P2002') return false;
  const text = `${JSON.stringify(e.meta ?? {})} ${e.message ?? ''}`;
  return /in_house_room|room_number/i.test(text);
}

/**
 * State-changing front-desk actions (M11 contract, "Owner / desk endpoints").
 * Each action re-reads the booking scoped to the route's property, changes it
 * with a status-guarded update and writes one BookingActivity row in the same
 * transaction.
 */
@Injectable()
export class DeskActionsService {
  private readonly logger = new Logger(DeskActionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: DeskRepository,
    private readonly bookingsRepo: BookingsRepository,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly events: TypedEventEmitter,
  ) {}

  // -------------------------------------------------------------------------
  // Check-in / check-out / no-show / reinstate
  // -------------------------------------------------------------------------

  async checkIn(propertyId: string, bookingId: string, dto: DeskCheckInDto, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const property = await this.repo.propertyOrThrow(propertyId);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);

    if (booking.status === BookingStatus.checked_in) {
      throw new ConflictException(
        booking.roomNumber ? `This guest is already checked in to room ${booking.roomNumber}.` : 'This guest is already checked in.',
      );
    }
    if (booking.status === BookingStatus.no_show) {
      throw new ConflictException('This booking was marked as a no-show. Reinstate it first if the guest has arrived.');
    }
    if (booking.status === BookingStatus.pending_payment || booking.paymentStatus !== PaymentStatus.success) {
      throw new ConflictException('This booking is not paid yet. Ask the guest to pay in the app before check-in.');
    }
    if (booking.status !== BookingStatus.confirmed) {
      throw new ConflictException('This booking cannot be checked in.');
    }
    if (dto.qrCode) {
      if (!booking.qrCode) throw new ConflictException('This QR was already used.');
      if (booking.qrCode !== dto.qrCode) throw new ConflictException('This QR does not match this booking.');
    }

    const now = new Date();
    const reinstated = await this.repo.wasReinstated(booking.id);
    const timing = checkInTimingError(booking, now, reinstated);
    if (timing) throw new ConflictException(timing);

    const rt = await this.repo.roomTypeOrThrow(propertyId, booking.roomTypeId);
    const maxGuests = maxGuestsAtCheckIn(booking.guestCount, rt.maxOccupancy);

    const room = trimRoomNumber(dto.roomNumber);
    // Same lock order as walk-ins (room type, then the property's room
    // numbers) so the two can never deadlock; reads only after the locks.
    const updated = await this.locked(async (tx) => {
      await lockRoomType(tx, booking.roomTypeId);
      await this.repo.lockRoomNumbers(tx, propertyId);
      const roomTakenBy = room ? await this.repo.roomTakenBy(tx, propertyId, room, booking.id) : null;
      const v = validateGuestDetails(dto, { requireGuestId: property.requireGuestId, maxGuests, roomTakenBy });
      if ('error' in v) {
        throw v.conflict ? new ConflictException(v.error) : new BadRequestException(v.error);
      }
      const d = v.value;
      const res = await tx.booking.updateMany({
        where: { id: booking.id, propertyId, status: BookingStatus.confirmed },
        data: {
          status: BookingStatus.checked_in,
          checkedInAt: now,
          checkedInByUserId: actor.id,
          qrCode: null, // a QR is single-use: never valid again after check-in
          roomNumber: d.roomNumber,
          guestIdType: d.guestIdType,
          guestIdLast4Encrypted: this.repo.encryptLast4(d.guestIdLast4),
          nationality: d.nationality,
          guestCount: d.guestCount,
          formCStatus: d.formCStatus as FormCStatus,
        },
      });
      if (res.count === 0) throw new ConflictException(REFRESH_MESSAGE);
      await this.repo.activity(tx, booking, actor, 'checked_in', checkInHistory(d));
      return (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
    }, room);

    if (updated.guestId) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_CHECKED_IN, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        roomId: updated.roomTypeId,
        guestUserId: updated.guestId,
        at: now.toISOString(),
      });
    }
    return this.repo.viewOne(updated, { typeName: roomTypeName(rt.type), viewer: await this.repo.viewer(user, property), withId: true });
  }

  async checkOut(propertyId: string, bookingId: string, dto: DeskCheckOutDto, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    if (booking.status !== BookingStatus.checked_in) {
      throw new ConflictException('This guest is not checked in.');
    }
    const now = new Date();
    const early = earlyCheckoutMessage(booking.guestName, booking.checkOutAt, now);
    if (early && dto.early !== true) {
      throw new ConflictException({ statusCode: 409, code: 'early_checkout', message: early });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.booking.updateMany({
        where: { id: booking.id, propertyId, status: BookingStatus.checked_in },
        data: {
          status: BookingStatus.completed,
          checkedOutAt: now,
          checkedOutByUserId: actor.id,
          // Keep the cleaning buffer from the actual check-out time.
          blockedUntil: new Date(now.getTime() + Math.max(0, booking.blockedUntil.getTime() - booking.checkOutAt.getTime())),
        },
      });
      if (res.count === 0) throw new ConflictException(REFRESH_MESSAGE);
      await this.repo.activity(tx, booking, actor, 'checked_out', checkoutHistory(booking.checkOutAt, now));
      return (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
    });

    if (updated.guestId) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_CHECKED_OUT, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        roomId: updated.roomTypeId,
        guestUserId: updated.guestId,
        at: now.toISOString(),
      });
    }
    return this.repo.viewOne(updated, {
      typeName: await this.typeName(propertyId, updated.roomTypeId),
      viewer: await this.viewerFor(propertyId, user),
    });
  }

  async noShow(propertyId: string, bookingId: string, dto: DeskOptionalReasonDto, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    if (booking.status !== BookingStatus.confirmed) {
      throw new ConflictException('Only a confirmed booking that has not checked in can be marked as a no-show.');
    }
    const now = new Date();
    const tooEarly = noShowTooEarlyMessage(booking.checkInAt, now);
    if (tooEarly) throw new ConflictException(tooEarly);
    const why = (dto.reason ?? '').trim();

    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.booking.updateMany({
        where: { id: booking.id, propertyId, status: BookingStatus.confirmed },
        data: { status: BookingStatus.no_show, noShowAt: now },
      });
      if (res.count === 0) throw new ConflictException(REFRESH_MESSAGE);
      await this.repo.activity(tx, booking, actor, 'no_show', `Marked no-show${why ? ` · ${why}` : ''}`);
      return (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
    });

    if (updated.guestId) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_NO_SHOW, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        guestUserId: updated.guestId,
        reason: why || 'Marked as a no-show by the hotel desk.',
      });
    }
    return this.repo.viewOne(updated, {
      typeName: await this.typeName(propertyId, updated.roomTypeId),
      viewer: await this.viewerFor(propertyId, user),
    });
  }

  async reinstate(propertyId: string, bookingId: string, reason: string, user: AuthUser) {
    const reasonErr = reasonError(reason);
    if (reasonErr) throw new BadRequestException(reasonErr);
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    if (booking.status !== BookingStatus.no_show) {
      throw new ConflictException('Only a no-show can be reinstated.');
    }
    const now = new Date();
    if (now >= booking.checkOutAt) {
      throw new ConflictException('This stay has already ended. Make a new booking instead.');
    }
    const rt = await this.repo.roomTypeOrThrow(propertyId, booking.roomTypeId);
    const typeName = roomTypeName(rt.type);

    const updated = await this.locked(async (tx) => {
      await lockRoomType(tx, rt.id);
      const fresh = await tx.roomType.findUnique({ where: { id: rt.id } });
      const sellable = sellableRooms(fresh ?? rt);
      const start = booking.checkInAt > now ? booking.checkInAt : now;
      const intervals = await blockedIntervals(tx, rt.id, start, booking.blockedUntil, booking.id);
      if (peakConcurrent(intervals, start, booking.blockedUntil) >= sellable) {
        throw new ConflictException(reinstateOverbookMessage(typeName, booking.checkOutAt));
      }
      const res = await tx.booking.updateMany({
        where: { id: booking.id, propertyId, status: BookingStatus.no_show },
        data: { status: BookingStatus.confirmed, noShowAt: null },
      });
      if (res.count === 0) throw new ConflictException(REFRESH_MESSAGE);
      await this.repo.activity(tx, booking, actor, 'reinstated', `Reinstated · ${reason.trim()}`);
      return (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
    });
    // TODO(notifications): the prototype says "The owner is notified" — no
    // owner-alert event exists yet; the History row is the audit trail.
    return this.repo.viewOne(updated, { typeName, viewer: await this.viewerFor(updated.propertyId, user) });
  }

  // -------------------------------------------------------------------------
  // Cancel and refund
  // -------------------------------------------------------------------------

  /**
   * Cancel and refund (security review H2): STAFF never; MANAGER an app
   * booking only before its check-in time and a walk-in only within 15 min of
   * creating it; OWNER / admin anytime. App bookings are refunded in full
   * (ledger refund legs, memo refund_due — the gateway refund itself is still a
   * TODO in sandbox); walk-ins reverse their ledger and record the money handed
   * back. Every refund notifies the owner.
   */
  async cancel(propertyId: string, bookingId: string, reason: string, user: AuthUser) {
    const reasonErr = reasonError(reason);
    if (reasonErr) throw new BadRequestException(reasonErr);
    const why = reason.trim();
    const property = await this.repo.propertyOrThrow(propertyId);
    const viewer = await this.repo.viewer(user, property);
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    const now = new Date();
    const denied = cancelDeniedReason(viewer.role, booking, now);
    if (denied) throw new ForbiddenException(denied);
    const typeName = await this.typeName(propertyId, booking.roomTypeId);

    if (booking.source === BookingSource.walk_in) {
      return this.cancelWalkIn(booking, why, actor, now, typeName, viewer);
    }

    const cancellable: BookingStatus[] = [BookingStatus.confirmed, BookingStatus.pending_payment];
    if (!cancellable.includes(booking.status)) {
      throw new ConflictException('This booking can no longer be cancelled.');
    }
    // Owner/manager "Cancel and refund" refunds in full (contract).
    const paid = booking.paymentStatus === PaymentStatus.success;
    const refundAmountPaise = paid ? booking.totalAmountPaise : 0;

    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.booking.updateMany({
        where: { id: booking.id, propertyId, status: { in: cancellable } },
        data: {
          status: BookingStatus.cancelled,
          cancelledAt: now,
          cancelledBy: `staff:${actor.id}`,
          cancelReason: why,
          refundAmountPaise,
          ...(refundAmountPaise > 0 ? { paymentStatus: PaymentStatus.refunded } : {}),
        },
      });
      if (res.count === 0) throw new ConflictException('This booking can no longer be cancelled.');
      const legs = onlineRefundLegs(booking, refundAmountPaise);
      if (legs.length >= 2) {
        await this.ledger.post({ txnRef: refundTxnRef(booking.bookingRef, now), refType: 'booking', refId: booking.id, legs }, tx);
      }
      await this.repo.activity(
        tx,
        booking,
        actor,
        'cancelled',
        refundAmountPaise > 0 ? `Cancelled and refunded ${inr(refundAmountPaise)} · ${why}` : `Cancelled · ${why}`,
      );
      return (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
    });

    if (updated.guestId) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_CANCELLED, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        guestUserId: updated.guestId,
        reason: why,
        refundAmountPaise,
      });
    }
    this.emitRefunded(updated, refundAmountPaise, why, actor, viewer);
    return this.repo.viewOne(updated, { typeName, viewer });
  }

  /** Owner notification for every refund (H2); the cancel email already tells the guest. */
  private emitRefunded(b: Booking, amountPaise: number, reason: string, actor: DeskActor, viewer: DeskViewer) {
    if (amountPaise <= 0) return;
    this.events.emit(DOMAIN_EVENTS.BOOKING_REFUNDED, {
      bookingId: b.id,
      bookingRef: b.bookingRef,
      hotelId: b.propertyId,
      ownerId: b.ownerId,
      guestUserId: b.guestId,
      amountPaise,
      isPartial: amountPaise < b.totalAmountPaise,
      reason,
      refundedBy: `${actor.name} (${viewer.role})`,
      notifyGuest: false,
    });
  }

  /**
   * Cancel a walk-in: undo every ledger leg posted for it (netted per account —
   * after the settling pair only a commission is left) and record negative
   * desk-payment rows so the shift's cash/UPI/card totals show the money
   * handed back.
   */
  private async cancelWalkIn(booking: Booking, why: string, actor: DeskActor, now: Date, typeName: string, viewer: DeskViewer) {
    const cancellable: BookingStatus[] = [BookingStatus.checked_in, BookingStatus.confirmed];
    if (!cancellable.includes(booking.status)) {
      throw new ConflictException('This walk-in can no longer be cancelled.');
    }
    const result = await this.prisma.$transaction(async (tx) => {
      const payments = await tx.deskPayment.findMany({ where: { bookingId: booking.id, propertyId: booking.propertyId } });
      const byMethod = new Map<DeskPaymentMethod, number>();
      for (const p of payments) byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + p.amountPaise);
      const refundPaise = [...byMethod.values()].reduce((s, v) => s + Math.max(0, v), 0);

      const res = await tx.booking.updateMany({
        where: { id: booking.id, propertyId: booking.propertyId, status: { in: cancellable } },
        data: {
          status: BookingStatus.cancelled,
          cancelledAt: now,
          cancelledBy: `staff:${actor.id}`,
          cancelReason: why,
          refundAmountPaise: refundPaise,
          paymentStatus: refundPaise > 0 ? PaymentStatus.refunded : booking.paymentStatus,
        },
      });
      if (res.count === 0) throw new ConflictException('This walk-in can no longer be cancelled.');

      for (const [method, amount] of byMethod) {
        if (amount <= 0) continue;
        await tx.deskPayment.create({
          data: {
            bookingId: booking.id,
            propertyId: booking.propertyId,
            method,
            amountPaise: -amount,
            reference: 'Refund on cancel',
            takenByUserId: actor.id,
            takenByName: actor.name,
          },
        });
      }

      const posted = await tx.ledgerEntry.findMany({
        where: {
          refType: 'booking',
          refId: booking.id,
          account: { in: [LedgerAccount.hotel_collected, LedgerAccount.owner_payable, LedgerAccount.platform_commission] },
        },
        select: { account: true, direction: true, amountPaise: true },
      });
      const legs = reversalLegs(posted, `${REFUND_DUE_MEMO}: walk-in cancelled ${booking.bookingRef}`);
      if (legs.length >= 2) {
        await this.ledger.post(
          { txnRef: `WALKIN-CANCEL-${booking.bookingRef}`, refType: 'booking', refId: booking.id, legs: toLedgerLegs(legs) },
          tx,
        );
      }
      await this.repo.activity(
        tx,
        booking,
        actor,
        'cancelled',
        refundPaise > 0 ? `Walk-in cancelled · ${inr(refundPaise)} handed back · ${why}` : `Walk-in cancelled · ${why}`,
      );
      return { after: (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking, refundPaise };
    });
    this.emitRefunded(result.after, result.refundPaise, why, actor, viewer);
    return this.repo.viewOne(result.after, { typeName, viewer });
  }

  // -------------------------------------------------------------------------
  // Notes and Form C
  // -------------------------------------------------------------------------

  async addNote(propertyId: string, bookingId: string, dto: DeskNoteDto, user: AuthUser) {
    const err = noteError(dto.text, dto.category);
    if (err) throw new BadRequestException(err);
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    const category = dto.category as NoteCategoryValue;
    return this.prisma.$transaction(async (tx) => {
      const note = await tx.bookingNote.create({
        data: {
          bookingId: booking.id,
          propertyId,
          category,
          text: dto.text.trim(),
          byUserId: actor.id,
          byName: actor.name,
        },
      });
      await this.repo.activity(tx, booking, actor, 'note_added', `Added ${noteLabel(category)} note`);
      return note;
    });
  }

  async recordFormC(propertyId: string, bookingId: string, formCRef: string, user: AuthUser) {
    const ref = normaliseFormCRef(formCRef);
    if ('error' in ref) throw new BadRequestException(ref.error);
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    if (booking.formCStatus === FormCStatus.not_needed) {
      throw new ConflictException('Form C is needed only for foreign guests.');
    }
    const wasFiled = booking.formCStatus === FormCStatus.filed;
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.booking.update({
        where: { id: booking.id },
        data: { formCStatus: FormCStatus.filed, formCRef: ref.value },
      });
      await this.repo.activity(
        tx,
        booking,
        actor,
        'form_c_filed',
        wasFiled ? `Form C reference changed to ${ref.value}` : `Form C submitted · ${ref.value}`,
      );
      return (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
    });
    return this.repo.viewOne(updated, {
      typeName: await this.typeName(propertyId, updated.roomTypeId),
      viewer: await this.viewerFor(propertyId, user),
      withId: true,
    });
  }

  // -------------------------------------------------------------------------
  // Extensions at the desk
  // -------------------------------------------------------------------------

  async extendQuote(propertyId: string, bookingId: string, hours: number) {
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    const property = await this.repo.propertyOrThrow(propertyId);
    const rt = await this.repo.roomTypeOrThrow(propertyId, booking.roomTypeId);
    const cfg = await this.pricing.configFor(property);
    const q = await this.priceExtension(booking, rt, cfg, hours);
    const newCheckOutAt = new Date(booking.checkOutAt.getTime() + hours * HOUR_MS);
    const newBlockedUntil = new Date(newCheckOutAt.getTime() + property.cleaningBufferMinutes * MINUTE_MS);
    const intervals = await blockedIntervals(this.prisma, rt.id, booking.checkOutAt, newBlockedUntil, booking.id);
    const sellable = sellableRooms(rt);
    const available = peakConcurrent(intervals, booking.checkOutAt, newBlockedUntil) < sellable;
    const remaining = cfg.maxStayDays * 24 - booking.durationHours;
    const maxHoursAvailable = longestStayFrom(intervals, sellable, booking.checkOutAt, property.cleaningBufferMinutes, remaining);
    return {
      ...withoutCommission(q),
      available,
      currentCheckOutAt: booking.checkOutAt,
      newCheckOutAt,
      maxHoursAvailable,
      message: available
        ? null
        : maxHoursAvailable > 0
          ? `Another guest has this ${roomTypeName(rt.type)} after ${istTimeLabel(new Date(booking.checkOutAt.getTime() + maxHoursAvailable * HOUR_MS))}. You can extend by up to ${maxHoursAvailable} h.`
          : `No ${roomTypeName(rt.type)} is free after ${istTimeLabel(booking.checkOutAt)}, so this stay can’t be extended.`,
    };
  }

  async extend(propertyId: string, bookingId: string, dto: DeskExtendDto, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    const property = await this.repo.propertyOrThrow(propertyId);
    const rt = await this.repo.roomTypeOrThrow(propertyId, booking.roomTypeId);
    const cfg = await this.pricing.configFor(property);
    const q = await this.priceExtension(booking, rt, cfg, dto.hours);
    if (q.totalPaise > 0 && !dto.payment?.method) {
      throw new BadRequestException('Pick how the guest paid: cash, the hotel’s UPI or the hotel’s card machine.');
    }
    const typeName = roomTypeName(rt.type);
    const newHours = booking.durationHours + dto.hours;
    const newCheckOutAt = new Date(booking.checkOutAt.getTime() + dto.hours * HOUR_MS);
    const newBlockedUntil = new Date(newCheckOutAt.getTime() + property.cleaningBufferMinutes * MINUTE_MS);
    const reference = (dto.payment?.reference ?? '').trim() || null;

    const result = await this.locked(async (tx) => {
      await lockRoomType(tx, rt.id);
      const fresh = await tx.roomType.findUnique({ where: { id: rt.id } });
      const intervals = await blockedIntervals(tx, rt.id, booking.checkOutAt, newBlockedUntil, booking.id);
      if (peakConcurrent(intervals, booking.checkOutAt, newBlockedUntil) >= sellableRooms(fresh ?? rt)) {
        throw new ConflictException(`No ${typeName} is free until ${istTimeLabel(newCheckOutAt)}, so this stay can’t be extended that long.`);
      }
      const res = await tx.booking.updateMany({
        where: {
          id: booking.id,
          propertyId,
          status: BookingStatus.checked_in,
          checkOutAt: booking.checkOutAt, // nobody extended it in the meantime
        },
        data: {
          checkOutAt: newCheckOutAt,
          blockedUntil: newBlockedUntil,
          durationHours: newHours,
          fullDays: Math.floor(newHours / 24),
          extraHours: newHours % 24,
          bookingType: newHours >= 24 ? BookingType.fullday : BookingType.hourly,
        },
      });
      if (res.count === 0) throw new ConflictException(REFRESH_MESSAGE);

      const ext = await tx.bookingExtension.create({
        data: {
          bookingId: booking.id,
          oldCheckOutAt: booking.checkOutAt,
          newCheckOutAt,
          hoursAdded: dto.hours,
          amountPaise: q.amountPaise,
          gstPaise: q.gstPaise,
          platformFeePaise: q.commissionPaise,
          actor: ExtensionActor.desk,
          actorUserId: actor.id,
          paymentRef: reference,
          reason: 'Extended at the desk',
        },
      });

      let deskPayment: DeskPayment | null = null;
      if (q.totalPaise > 0 && dto.payment) {
        deskPayment = await tx.deskPayment.create({
          data: {
            bookingId: booking.id,
            propertyId,
            extensionId: ext.id,
            method: dto.payment.method,
            amountPaise: q.totalPaise,
            reference,
            takenByUserId: actor.id,
            takenByName: actor.name,
          },
        });
        const legs = deskSaleLegs(q.amountPaise, q.gstPaise, q.commissionPaise, `Desk extension ${booking.bookingRef}`);
        await this.ledger.post(
          { txnRef: `DESKEXT-${booking.bookingRef}-${ext.id.slice(0, 8)}`, refType: 'booking', refId: booking.id, legs: toLedgerLegs(legs) },
          tx,
        );
      }

      const paid = q.totalPaise > 0 && dto.payment ? ` · ${inr(q.totalPaise)} paid (${methodLabel(dto.payment.method)})` : ' · no extra charge';
      await this.repo.activity(
        tx,
        booking,
        actor,
        'extended',
        `Extended by ${dto.hours} h to ${istTimeLabel(newCheckOutAt)}${paid}`,
      );
      const after = (await tx.booking.findUnique({ where: { id: booking.id } })) as Booking;
      return { after, ext, deskPayment };
    });
    const updated = result.after;

    if (updated.guestId) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_EXTENDED, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        guestUserId: updated.guestId,
        newCheckOutAt: newCheckOutAt.toISOString(),
        extensionAmountPaise: q.totalPaise,
      });
    }
    const view = await this.repo.viewOne(updated, { typeName, viewer: await this.repo.viewer(user, property) });
    return { booking: view, extension: result.ext, deskPayment: result.deskPayment, quote: withoutCommission(q) };
  }

  /**
   * Price an extension: price(new total) − alreadyChargedBase (booking base,
   * which holds app extensions, + desk + admin extensions), at the booking's
   * snapshot rates. Desk money never folds into booking.baseAmountPaise
   * (payouts read that column and must exclude hotel-held money). Desk
   * extensions use the walk-in commission rate (money held by the hotel).
   */
  private async priceExtension(booking: Booking, rt: RoomType, cfg: PricingConfig, hours: number) {
    if (booking.status !== BookingStatus.checked_in) {
      throw new ConflictException('Only in-house guests can be extended at the desk.');
    }
    if (!Number.isInteger(hours) || hours < 1) throw new BadRequestException('Add at least 1 hour.');
    const maxHours = cfg.maxStayDays * 24;
    if (booking.durationHours + hours > maxHours) {
      throw new BadRequestException(
        `Stays can be at most ${cfg.maxStayDays} days. This one can be extended by up to ${Math.max(0, maxHours - booking.durationHours)} h.`,
      );
    }
    const alreadyCharged = await alreadyChargedBase(this.prisma, booking);
    try {
      return this.pricing.extensionWith(
        cfg,
        extensionRates(booking, rt),
        booking.durationHours,
        hours,
        alreadyCharged,
        Number(booking.gstRatePct),
        { walkIn: true },
      );
    } catch (err) {
      if (err instanceof PricingError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  /**
   * POST bookings/:id/collect `{ method, reference? }` {O,M,S}: take the money
   * still due for admin extensions (amountDuePaise) at the desk. One
   * DeskPayment per due extension (extensionId set, so it is no longer due)
   * and desk ledger legs (held by the hotel, settled at once). Serialised per
   * booking so two desks can't collect the same amount twice.
   */
  async collect(propertyId: string, bookingId: string, dto: DeskPaymentDto, user: AuthUser) {
    const property = await this.repo.propertyOrThrow(propertyId);
    const viewer = await this.repo.viewer(user, property);
    const actor = await this.repo.actor(user);
    const booking = await this.repo.bookingOrThrow(propertyId, bookingId);
    const collectable: BookingStatus[] = [BookingStatus.checked_in, BookingStatus.completed];
    if (!collectable.includes(booking.status)) {
      throw new ConflictException('Nothing can be collected for this booking.');
    }
    const method = dto.method;
    if (!method || !(DESK_METHODS as string[]).includes(method)) {
      throw new BadRequestException('Pick how the guest paid: cash, the hotel’s UPI or the hotel’s card machine.');
    }
    const reference = (dto.reference ?? '').trim() || null;

    const result = await this.locked(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'collect:' + booking.id}::text, 0))`;
      const due = (await uncollectedAdminExtensions(tx, [booking.id])).get(booking.id) ?? [];
      if (due.length === 0) throw new ConflictException('Nothing is due on this booking.');
      const payments: DeskPayment[] = [];
      for (const e of due) {
        payments.push(
          await tx.deskPayment.create({
            data: {
              bookingId: booking.id,
              propertyId,
              extensionId: e.id,
              method,
              amountPaise: e.amountPaise + e.gstPaise,
              reference,
              takenByUserId: actor.id,
              takenByName: actor.name,
            },
          }),
        );
        const legs = deskSaleLegs(e.amountPaise, e.gstPaise, e.platformFeePaise, `Collected for extra hours ${booking.bookingRef}`);
        await this.ledger.post(
          { txnRef: `DESKCOLLECT-${booking.bookingRef}-${e.id.slice(0, 8)}`, refType: 'booking', refId: booking.id, legs: toLedgerLegs(legs) },
          tx,
        );
      }
      const total = dueTotal(due);
      await this.repo.activity(tx, booking, actor, 'collected', `Collected ${inr(total)} (${methodLabel(method)}) for extra hours`);
      return { payments, total };
    });
    const after = (await this.prisma.booking.findUnique({ where: { id: booking.id } })) as Booking;
    const view = await this.repo.viewOne(after, { typeName: await this.typeName(propertyId, after.roomTypeId), viewer });
    return { booking: view, collectedPaise: result.total, deskPayments: result.payments };
  }

  // -------------------------------------------------------------------------
  // Walk-ins
  // -------------------------------------------------------------------------

  async createWalkIn(propertyId: string, dto: DeskWalkInDto, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const property = await this.repo.propertyOrThrow(propertyId);
    if (property.status !== PropertyStatus.approved || !property.isActive) {
      throw new ConflictException('This property is not live yet, so walk-ins can’t be booked.');
    }
    // roomTypeId comes from the body: it is accepted only if it belongs to the route's property.
    const rt = await this.repo.roomTypeOrThrow(propertyId, dto.roomTypeId);
    const typeName = roomTypeName(rt.type);
    const cfg = await this.pricing.getConfig();
    const minHours = Math.max(cfg.minBookingHours, property.minBookingHours ?? DEFAULT_MIN_BOOKING_HOURS);
    const maxHours = cfg.maxStayDays * 24;
    const hoursErr = stayHoursError(dto.hours, minHours, maxHours);
    if (hoursErr) throw new BadRequestException(hoursErr);

    const guest = validateWalkInGuest(dto);
    if ('error' in guest) throw new BadRequestException(guest.error);

    // Festival prices go by today's IST date; the booking keeps them.
    const priced = await this.pricing.roomOn(rt, new Date(), cfg);
    let quote: Quote;
    try {
      quote = this.pricing.quoteWith(cfg, priced.room, dto.hours, { walkIn: true, gstFree: !property.gstRegistered });
      if (priced.rule) quote.snapshot = { ...quote.snapshot, priceRule: priced.rule };
    } catch (err) {
      if (err instanceof PricingError) throw new BadRequestException(err.message);
      throw err;
    }

    const now = floorToMinute(new Date());
    const checkOutAt = new Date(now.getTime() + dto.hours * HOUR_MS);
    const blockedUntil = new Date(checkOutAt.getTime() + property.cleaningBufferMinutes * MINUTE_MS);
    const misuse = await this.findRecentAppBookings(propertyId, guest.value.guestPhone, now);
    const bookingRef = await this.bookingsRepo.generateBookingRef();
    const { method, reference } = guest.value;

    const created = await this.locked(async (tx) => {
      await lockRoomType(tx, rt.id);
      await this.repo.lockRoomNumbers(tx, propertyId);
      const fresh = (await tx.roomType.findUnique({ where: { id: rt.id } })) ?? rt;
      const sellable = sellableRooms(fresh);
      if (sellable <= 0) throw new ConflictException(`${typeName} is not on sale right now.`);

      const room = trimRoomNumber(dto.roomNumber);
      const roomTakenBy = room ? await this.repo.roomTakenBy(tx, propertyId, room) : null;
      const v = validateGuestDetails(dto, {
        requireGuestId: property.requireGuestId,
        maxGuests: fresh.maxOccupancy && fresh.maxOccupancy > 0 ? fresh.maxOccupancy : DEFAULT_WALK_IN_MAX_GUESTS,
        roomTakenBy,
      });
      if ('error' in v) throw v.conflict ? new ConflictException(v.error) : new BadRequestException(v.error);
      const d = v.value;

      const intervals = await blockedIntervals(tx, rt.id, now, blockedUntil);
      if (peakConcurrent(intervals, now, blockedUntil) >= sellable) {
        throw new ConflictException(`No ${typeName} is free for the next ${stayLabel(dto.hours)}. Pick a shorter stay or another room type.`);
      }

      const flagNotes = misuse.length
        ? `Same phone booked this property in the app in the last 24 h (${misuse.join(', ')}).`
        : null;
      const booking = await tx.booking.create({
        data: {
          bookingRef,
          propertyId,
          roomTypeId: rt.id,
          ownerId: property.ownerId,
          guestId: null,
          source: BookingSource.walk_in,
          createdByUserId: actor.id,
          bookingType: dto.hours >= 24 ? BookingType.fullday : BookingType.hourly,
          checkInAt: now,
          checkOutAt,
          blockedUntil,
          durationHours: dto.hours,
          fullDays: quote.fullDays,
          extraHours: quote.extraHours,
          gstRatePct: quote.gstRatePct,
          pricingSnapshot: quote.snapshot as unknown as Prisma.InputJsonValue,
          guestCount: d.guestCount,
          roomNumber: d.roomNumber,
          guestIdType: d.guestIdType,
          guestIdLast4Encrypted: this.repo.encryptLast4(d.guestIdLast4),
          nationality: d.nationality,
          formCStatus: d.formCStatus as FormCStatus,
          checkedInByUserId: actor.id,
          checkedInAt: now,
          guestName: guest.value.guestName,
          guestPhone: guest.value.guestPhone,
          baseAmountPaise: quote.basePaise,
          gstAmountPaise: quote.gstPaise,
          platformFeePaise: quote.commissionPaise,
          // A walk-in is the hotel's own sale: the hotel charges and pays the GST.
          ...bookingTaxColumns(
            bookingTaxes({ source: 'walk_in', hotelGstRegistered: property.gstRegistered, basePaise: quote.basePaise, gstPaise: quote.gstPaise, commissionPaise: quote.commissionPaise }, cfg),
          ),
          totalAmountPaise: quote.totalPaise,
          status: BookingStatus.checked_in,
          paymentStatus: PaymentStatus.success,
          paymentRef: `desk:${method}`,
          isFlagged: misuse.length > 0,
          flagType: misuse.length ? MISUSE_FLAG : null,
          flagNotes,
        },
      });

      if (quote.totalPaise > 0) {
        await tx.deskPayment.create({
          data: {
            bookingId: booking.id,
            propertyId,
            method: method as DeskPaymentMethod,
            amountPaise: quote.totalPaise,
            reference,
            takenByUserId: actor.id,
            takenByName: actor.name,
          },
        });
        const legs = deskSaleLegs(quote.basePaise, quote.gstPaise, quote.commissionPaise, `Walk-in ${bookingRef}`);
        await this.ledger.post(
          { txnRef: `WALKIN-${bookingRef}`, refType: 'booking', refId: booking.id, legs: toLedgerLegs(legs) },
          tx,
        );
      }

      const idPart = idRecordedLabel(d);
      await this.repo.activity(
        tx,
        booking,
        actor,
        'walk_in_created',
        `Walk-in · room ${d.roomNumber} · ${stayLabel(dto.hours)}${idPart} · ${inr(quote.totalPaise)} paid (${methodLabel(method as DeskPaymentMethod)})`,
      );

      if (misuse.length) {
        await tx.anomaly.create({
          data: {
            ruleId: MISUSE_FLAG,
            severity: AnomalySeverity.medium,
            entityType: AnomalyEntityType.booking,
            entityId: booking.id,
            description: `Walk-in ${bookingRef} uses a phone that booked this property in the app in the last 24 hours. The guest may have been moved to cash to skip commission.`,
            evidence: { walkInRef: bookingRef, appBookingRefs: misuse, phoneLast4: guest.value.guestPhone.slice(-4), propertyId },
          },
        });
      }
      return { booking, last4: d.guestIdLast4 };
    }, trimRoomNumber(dto.roomNumber));

    if (created.booking.isFlagged) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_FLAGGED, {
        bookingId: created.booking.id,
        bookingRef: created.booking.bookingRef,
        hotelId: created.booking.propertyId,
        flagType: MISUSE_FLAG,
        flagNotes: created.booking.flagNotes,
      });
    }
    const view = await this.repo.viewOne(created.booking, { typeName, viewer: await this.repo.viewer(user, property) });
    return { ...view, guestIdMasked: maskGuestId(created.last4), quote: withoutCommission(quote) };
  }

  /**
   * App bookings at this property in the 24 h before `now` from the same phone
   * (last 10 digits), matched on the booking's contact phone or the guest's
   * account phone. Returns their booking refs.
   */
  private async findRecentAppBookings(propertyId: string, phone10: string, now: Date): Promise<string[]> {
    const since = new Date(now.getTime() - 24 * HOUR_MS);
    const account = await this.prisma.user.findUnique({ where: { phone: phone10 }, select: { id: true } });
    const accountId = account?.id ?? null;
    const rows = await this.prisma.$queryRaw<Array<{ booking_ref: string }>>`
      SELECT b.booking_ref
      FROM bookings.bookings b
      WHERE b.property_id = ${propertyId}::uuid
        AND b.source = 'app'
        AND b.created_at >= ${since}
        AND (
          right(regexp_replace(coalesce(b.guest_phone, ''), '\\D', '', 'g'), 10) = ${phone10}
          OR (${accountId}::uuid IS NOT NULL AND b.guest_id = ${accountId}::uuid)
        )
      ORDER BY b.created_at DESC
      LIMIT 5
    `;
    return rows.map((r) => r.booking_ref);
  }

  // -------------------------------------------------------------------------
  // Rooms: out of order and pause
  // -------------------------------------------------------------------------

  async setOutOfOrder(propertyId: string, roomId: string, dto: OutOfOrderDto, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const rt = await this.repo.roomTypeOrThrow(propertyId, roomId);
    const now = new Date();
    // Peak over every future booking, not just the next few hours.
    const until = new Date(now.getTime() + OUT_OF_ORDER_HORIZON_DAYS * 24 * HOUR_MS);
    const updated = await this.locked(async (tx) => {
      await lockRoomType(tx, rt.id);
      const fresh = (await tx.roomType.findUnique({ where: { id: rt.id } })) ?? rt;
      const intervals = await blockedIntervals(tx, rt.id, now, until);
      const err = outOfOrderError(dto.count, dto.reason, fresh.count, peakConcurrent(intervals, now, until));
      if (err) throw err.conflict ? new ConflictException(err.error) : new BadRequestException(err.error);
      return tx.roomType.update({
        where: { id: rt.id },
        data: { outOfOrderCount: dto.count, outOfOrderReason: dto.count > 0 ? (dto.reason ?? '').trim() : null },
      });
    });
    this.logger.log({ event: 'desk.room_out_of_order', propertyId, roomTypeId: rt.id, count: dto.count, by: actor.id });
    return { ...updated, name: roomTypeName(updated.type), sellable: sellableRooms(updated) };
  }

  async setPaused(propertyId: string, roomId: string, paused: boolean, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const rt = await this.repo.roomTypeOrThrow(propertyId, roomId);
    // Under the room-type lock the booking paths take, so a booking can't land
    // between the "nobody booked" check and the pause.
    const updated = await this.locked(async (tx) => {
      await lockRoomType(tx, rt.id);
      const fresh = (await tx.roomType.findUnique({ where: { id: rt.id } })) ?? rt;
      if (paused && !fresh.isPaused) {
        const active = await tx.booking.count({
          where: {
            roomTypeId: rt.id,
            status: { in: ACTIVE_STATUSES },
            OR: [{ blockedUntil: { gt: new Date() } }, { status: BookingStatus.checked_in }],
          },
        });
        const msg = pauseBlockedMessage(roomTypeName(fresh.type), active);
        if (msg) throw new ConflictException(msg);
      }
      return tx.roomType.update({ where: { id: rt.id }, data: { isPaused: paused } });
    });
    this.logger.log({ event: 'desk.room_paused', propertyId, roomTypeId: rt.id, paused, by: actor.id });
    return { ...updated, name: roomTypeName(updated.type), sellable: sellableRooms(updated) };
  }

  // -------------------------------------------------------------------------

  private async viewerFor(propertyId: string, user: AuthUser): Promise<DeskViewer> {
    return this.repo.viewer(user, await this.repo.propertyOrThrow(propertyId));
  }

  private async typeName(propertyId: string, roomTypeId: string): Promise<string> {
    const rt = await this.prisma.roomType.findFirst({ where: { id: roomTypeId, propertyId }, select: { type: true } });
    return rt ? roomTypeName(rt.type) : '';
  }

  /**
   * Locked section (READ COMMITTED + advisory lock taken first, see
   * withLockedTransaction). Repeated deadlocks and transactions that time out
   * become clean 409s; a room number taken by the database backstop index
   * becomes the usual "Room X is occupied" 409.
   */
  private async locked<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, roomNumber?: string): Promise<T> {
    try {
      return await withLockedTransaction(this.prisma, fn);
    } catch (err) {
      if (err instanceof BookingConflictError) throw new ConflictException(BUSY_MESSAGE);
      if (err instanceof TransactionBusyError) throw new ConflictException(BUSY_TRY_AGAIN_MESSAGE);
      if (roomNumber && isInHouseRoomClash(err)) {
        throw new ConflictException(`Room ${roomNumber} is occupied by another guest. Pick another room.`);
      }
      throw err;
    }
  }
}
